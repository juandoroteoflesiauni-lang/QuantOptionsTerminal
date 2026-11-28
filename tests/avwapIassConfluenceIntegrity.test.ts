import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IASS_CONFIG,
  classifyIassTier,
  computeConfluenceContext,
  computeHybridBands,
  computeIass,
  type Bar,
  type ConfluenceContextInput,
  type IassFeatures,
} from '../src/core/avwap/index.js';
import { normCdf } from '../src/core/options/math.js';
import { getWelfordOutput } from '../src/core/welford.js';
import { InstitutionalAvwapRuntime } from '../src/server/avwap/index.js';

const REPO_ROOT = process.cwd();
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures/avwap_iass_confluence_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools/gen_avwap_iass_confluence_fixture.py');

interface OracleIassExpected {
  readonly w_system: number;
  readonly w_applicable: number;
  readonly w_observed: number;
  readonly q_observed: number;
  readonly effective_weights: Readonly<Record<'M' | 'D' | 'F' | 'S', number>>;
  readonly weighted_contributions: Readonly<Record<'M' | 'D' | 'F' | 'S', number>>;
  readonly applicable_coverage: number | null;
  readonly applicable_coverage_state: 'FINITE' | 'NAN';
  readonly system_coverage: number | null;
  readonly system_coverage_state: 'FINITE' | 'NAN';
  readonly data_coverage: number | null;
  readonly score_available: number | null;
  readonly score_available_state: 'FINITE' | 'NAN';
  readonly score_renormalized: number | null;
  readonly score_conservative: number;
  readonly manski_worst_case_bounds: readonly [number, number];
  readonly manski_width: number;
  readonly tier: 'TIER_1' | 'TIER_2' | 'NOISE' | 'INSUFFICIENT_DATA';
  readonly status: 'OK' | 'PARTIAL_COVERAGE' | 'INSUFFICIENT_DATA';
  readonly pillar_scores: Readonly<Record<'M' | 'D' | 'F' | 'S', number | null>>;
  readonly component_scores: Readonly<Record<string, number | null>>;
  readonly component_coverage: Readonly<Record<'M' | 'D' | 'F' | 'S', number>>;
  readonly pillar_availability: Readonly<Record<'M' | 'D' | 'F' | 'S', string>>;
  readonly degradation_reasons: readonly string[];
}

interface OracleConfluenceExpected {
  readonly polarity_resolved: 'LONG' | 'SHORT' | 'NEUTRAL';
  readonly derivatives_supported: boolean;
  readonly w_system_bounce: number;
  readonly w_applicable_bounce: number;
  readonly w_observed_bounce: number;
  readonly observed_numerator_bounce?: number;
  readonly w_system_breakout: number;
  readonly w_applicable_breakout: number;
  readonly w_observed_breakout: number;
  readonly observed_numerator_breakout?: number;
  readonly bounce_applicable_coverage: number | null;
  readonly bounce_applicable_coverage_state: 'FINITE' | 'NAN';
  readonly bounce_system_coverage: number | null;
  readonly bounce_system_coverage_state: 'FINITE' | 'NAN';
  readonly breakout_applicable_coverage: number | null;
  readonly breakout_applicable_coverage_state: 'FINITE' | 'NAN';
  readonly breakout_system_coverage: number | null;
  readonly breakout_system_coverage_state: 'FINITE' | 'NAN';
  readonly bounce_confluence_score: number | null;
  readonly bounce_confluence_score_state: 'FINITE' | 'NAN';
  readonly breakout_confluence_score: number | null;
  readonly breakout_confluence_score_state: 'FINITE' | 'NAN';
  readonly gamma_regime: string;
  readonly vol_regime: string;
  readonly mean_reversion_context_active: boolean;
  readonly k_wall_resolved?: number | null;
  readonly spatial_kernels: Readonly<Record<string, number | null>>;
}

interface P03ReferenceFixture {
  readonly meta: {
    readonly fixture_id: string;
    readonly numeric_tolerance_abs: number;
  };
  readonly gv_6_2_fixed_prior_paradox: {
    readonly asset_a: {
      readonly features: Record<string, unknown>;
      readonly legacy_diagnostic: { readonly score_old: number };
      readonly expected: OracleIassExpected;
    };
    readonly asset_b: {
      readonly features: Record<string, unknown>;
      readonly legacy_diagnostic: { readonly score_old: number };
      readonly expected: OracleIassExpected;
    };
    readonly ranking_check: {
      readonly legacy_inverted_a_gt_b: boolean;
      readonly p0_3_corrected_a_lt_b: boolean;
    };
  };
  readonly gv_6_3_coverage_sensitivity: {
    readonly rows: readonly {
      readonly theoretical_s_param: number;
      readonly target_coverage: number;
      readonly theoretical_manski_bounds: readonly [number, number];
      readonly theoretical_width: number;
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    }[];
  };
  readonly gv_6_4_intra_pillar_coverage: {
    readonly single_partial_m: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly two_pillars_partial_m_complete_s: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly unequal_subweights_m_and_d: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
  };
  readonly gv_6_5_byma_lite_vs_d_missing: {
    readonly byma_lite_not_supported: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly derivatives_applicable_missing: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
  };
  readonly gv_6_6_ex_dividend_regular_negative_control: {
    readonly progression: readonly {
      readonly step_id: string;
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    }[];
  };
  readonly gv_6_7_sigma_hybrid_activation: {
    readonly cases: readonly {
      readonly case_id: string;
      readonly input: Record<string, unknown>;
      readonly sigma_hybrid_non_finite?: string | null;
      readonly expected: OracleConfluenceExpected;
    }[];
  };
  readonly gv_6_8_confluence_denominators: {
    readonly derivatives_not_supported: {
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    };
    readonly derivatives_supported_missing: {
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    };
    readonly spatial_regime_not_supported: {
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    };
    readonly spatial_regime_supported_missing: {
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    };
  };
  readonly gv_6_9_neutral_polarity: Readonly<
    Record<
      string,
      {
        readonly input: Record<string, unknown>;
        readonly expected: OracleConfluenceExpected;
      }
    >
  >;
  readonly gv_6_10_invalid_and_edge_cases: {
    readonly confluence_invalid_guards: readonly {
      readonly case_id: string;
      readonly non_finite_field?: 'atr14' | 'avwapPrice';
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    }[];
    readonly iass_case_a_all_applicable_missing: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly iass_case_b_none_applicable: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly iass_genuine_zero_observations: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly iass_stale_pillar_d: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly iass_not_supported_ignores_residual_cache: {
      readonly features: Record<string, unknown>;
      readonly expected: OracleIassExpected;
    };
    readonly confluence_not_supported_ignores_residual_cache: {
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    };
    readonly confluence_genuine_zero_observations: {
      readonly input: Record<string, unknown>;
      readonly expected: OracleConfluenceExpected;
    };
  };
}

const REF = JSON.parse(readFileSync(FIXTURE_PATH, 'utf-8')) as P03ReferenceFixture;
const TOL = 1e-9;

function mustExist<T>(val: T | undefined | null, label: string): T {
  if (val === undefined || val === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return val;
}

function assertCloseTol(actual: number, expected: number, label: string): void {
  expect(Number.isFinite(actual), `${label}: expected finite, got ${String(actual)}`).toBe(true);
  expect(Math.abs(actual - expected), `${label}: |${String(actual)} - ${String(expected)}| > ${String(TOL)}`).toBeLessThanOrEqual(TOL);
}

function assertCoreVsOracleNum(
  actual: number,
  expected: number | null,
  state: 'FINITE' | 'NAN',
  label: string,
): void {
  if (state === 'NAN' || expected === null) {
    expect(Number.isNaN(actual), `${label}: expected NaN in core, got ${String(actual)}`).toBe(true);
  } else {
    assertCloseTol(actual, expected, label);
  }
}

function assertIassMatchesOracle(actual: ReturnType<typeof computeIass>, expected: OracleIassExpected, ctx: string): void {
  const ext = actual as unknown as {
    readonly scoreAvailable: number;
    readonly applicableCoverage: number;
    readonly systemCoverage: number;
    readonly manskiWorstCaseBounds: readonly [number, number];
    readonly pillarAvailability: Readonly<Record<'M' | 'D' | 'F' | 'S', string>>;
  };

  assertCoreVsOracleNum(ext.applicableCoverage, expected.applicable_coverage, expected.applicable_coverage_state, `${ctx}.applicableCoverage`);
  assertCoreVsOracleNum(ext.systemCoverage, expected.system_coverage, expected.system_coverage_state, `${ctx}.systemCoverage`);
  assertCoreVsOracleNum(actual.dataCoverage, expected.data_coverage, expected.system_coverage_state, `${ctx}.dataCoverage`);
  assertCoreVsOracleNum(ext.scoreAvailable, expected.score_available, expected.score_available_state, `${ctx}.scoreAvailable`);

  if (expected.score_renormalized === null) {
    expect(actual.scoreRenormalized, `${ctx}.scoreRenormalized`).toBeNull();
  } else {
    expect(actual.scoreRenormalized, `${ctx}.scoreRenormalized`).not.toBeNull();
    assertCloseTol(actual.scoreRenormalized as number, expected.score_renormalized, `${ctx}.scoreRenormalized`);
  }

  assertCloseTol(actual.scoreConservative, expected.score_conservative, `${ctx}.scoreConservative`);
  assertCloseTol(ext.manskiWorstCaseBounds[0], expected.manski_worst_case_bounds[0], `${ctx}.manskiLower`);
  assertCloseTol(ext.manskiWorstCaseBounds[1], expected.manski_worst_case_bounds[1], `${ctx}.manskiUpper`);
  assertCloseTol(
    ext.manskiWorstCaseBounds[1] - ext.manskiWorstCaseBounds[0],
    expected.manski_width,
    `${ctx}.manskiWidth`,
  );
  // Compatibility aliases (Section 4.9)
  assertCloseTol(actual.scoreConservative, ext.manskiWorstCaseBounds[0], `${ctx}.alias.scoreConservative`);
  if (Number.isFinite(ext.scoreAvailable)) {
    assertCloseTol(actual.scoreRenormalized as number, ext.scoreAvailable, `${ctx}.alias.scoreRenormalized`);
  } else {
    expect(actual.scoreRenormalized).toBeNull();
  }

  expect(actual.tier, `${ctx}.tier`).toBe(expected.tier);
  expect(actual.status, `${ctx}.status`).toBe(expected.status);
  expect(ext.pillarAvailability, `${ctx}.pillarAvailability`).toEqual(expected.pillar_availability);

  for (const p of ['M', 'D', 'F', 'S'] as const) {
    assertCloseTol(actual.componentCoverage[p], expected.component_coverage[p], `${ctx}.componentCoverage.${p}`);
    const expP = expected.pillar_scores[p];
    const actP = actual.pillarScores[p];
    if (expP === null) {
      expect(actP, `${ctx}.pillarScores.${p}`).toBeNull();
    } else {
      expect(actP, `${ctx}.pillarScores.${p}`).not.toBeNull();
      assertCloseTol(actP as number, expP, `${ctx}.pillarScores.${p}`);
    }
  }
}

function assertConfluenceMatchesOracle(
  actual: ReturnType<typeof computeConfluenceContext>,
  expected: OracleConfluenceExpected,
  ctx: string,
): void {
  const ext = actual as unknown as {
    readonly polarity: string;
    readonly derivativesSupported: boolean;
    readonly wApplicableBounce: number;
    readonly wApplicableBreakout: number;
    readonly wObservedBounce: number;
    readonly wObservedBreakout: number;
    readonly bounceApplicableCoverage: number;
    readonly bounceSystemCoverage: number;
    readonly breakoutApplicableCoverage: number;
    readonly breakoutSystemCoverage: number;
  };

  expect(ext.polarity, `${ctx}.polarity`).toBe(expected.polarity_resolved);
  expect(ext.derivativesSupported, `${ctx}.derivativesSupported`).toBe(expected.derivatives_supported);
  assertCloseTol(ext.wApplicableBounce, expected.w_applicable_bounce, `${ctx}.wApplicableBounce`);
  assertCloseTol(ext.wApplicableBreakout, expected.w_applicable_breakout, `${ctx}.wApplicableBreakout`);
  assertCloseTol(ext.wObservedBounce, expected.w_observed_bounce, `${ctx}.wObservedBounce`);
  assertCloseTol(ext.wObservedBreakout, expected.w_observed_breakout, `${ctx}.wObservedBreakout`);

  assertCoreVsOracleNum(
    ext.bounceApplicableCoverage,
    expected.bounce_applicable_coverage,
    expected.bounce_applicable_coverage_state,
    `${ctx}.bounceApplicableCoverage`,
  );
  assertCoreVsOracleNum(
    ext.bounceSystemCoverage,
    expected.bounce_system_coverage,
    expected.bounce_system_coverage_state,
    `${ctx}.bounceSystemCoverage`,
  );
  assertCoreVsOracleNum(
    ext.breakoutApplicableCoverage,
    expected.breakout_applicable_coverage,
    expected.breakout_applicable_coverage_state,
    `${ctx}.breakoutApplicableCoverage`,
  );
  assertCoreVsOracleNum(
    ext.breakoutSystemCoverage,
    expected.breakout_system_coverage,
    expected.breakout_system_coverage_state,
    `${ctx}.breakoutSystemCoverage`,
  );
  assertCoreVsOracleNum(
    actual.bounceConfluenceScore,
    expected.bounce_confluence_score,
    expected.bounce_confluence_score_state,
    `${ctx}.bounceConfluenceScore`,
  );
  assertCoreVsOracleNum(
    actual.breakoutConfluenceScore,
    expected.breakout_confluence_score,
    expected.breakout_confluence_score_state,
    `${ctx}.breakoutConfluenceScore`,
  );

  expect(actual.gammaRegime, `${ctx}.gammaRegime`).toBe(expected.gamma_regime);
  expect(actual.volRegime, `${ctx}.volRegime`).toBe(expected.vol_regime);
  expect(actual.meanReversionContextActive, `${ctx}.meanReversionContextActive`).toBe(
    expected.mean_reversion_context_active,
  );
}

function buildSyntheticTradingBars(startUtcSec: number, count: number, basePrice = 100): Bar[] {
  const out: Bar[] = [];
  let curSec = startUtcSec;
  for (let i = 0; i < count; i += 1) {
    const close = basePrice + i * 0.4;
    const open = close - 0.2;
    const high = close + 1.0;
    const low = close - 1.0;
    out.push({
      time: curSec,
      open,
      high,
      low,
      close,
      volume: 1_000_000 + (i % 5) * 50_000,
      vw: (high + low + close) / 3,
    });
    curSec += 86_400;
    const dow = new Date(curSec * 1000).getUTCDay();
    if (dow === 6) curSec += 2 * 86_400;
    else if (dow === 0) curSec += 86_400;
  }
  return out;
}

describe('P0-3 — AVWAP Integrity: sigmaHybrid propagation, prior-free IASS, Manski bounds & Confluence denominators', () => {
  describe('Grupo A — IASS y Cotas Deterministas de Manski', () => {
    it('A1 (GV 6.2): elimina la paradoja de inversión de ranking del prior fijo 35.0', () => {
      const { asset_a, asset_b, ranking_check } = REF.gv_6_2_fixed_prior_paradox;
      expect(ranking_check.legacy_inverted_a_gt_b).toBe(true);
      expect(asset_a.legacy_diagnostic.score_old).toBeCloseTo(30.5, 12);
      expect(asset_b.legacy_diagnostic.score_old).toBeCloseTo(25.0, 12);

      const resA = computeIass(asset_a.features as unknown as IassFeatures);
      const resB = computeIass(asset_b.features as unknown as IassFeatures);

      assertIassMatchesOracle(resA, asset_a.expected, 'GV6.2.AssetA');
      assertIassMatchesOracle(resB, asset_b.expected, 'GV6.2.AssetB');
      expect(resA.scoreConservative).toBeLessThan(resB.scoreConservative);
    });

    it('A2 (GV 6.3): verifica sensibilidad a cobertura, ancho (1-c)*100, colapso en c=1 y NaN en c=0', () => {
      const byS = new Map<number, { cov: number; lower: number }[]>();

      for (const row of REF.gv_6_3_coverage_sensitivity.rows) {
        const res = computeIass(row.features as unknown as IassFeatures);
        const label = `GV6.3(S=${String(row.theoretical_s_param)},c=${String(row.target_coverage)})`;
        assertIassMatchesOracle(res, row.expected, label);

        const ext = res as unknown as {
          readonly manskiWorstCaseBounds: readonly [number, number];
          readonly scoreAvailable: number;
          readonly applicableCoverage: number;
        };
        const [lo, hi] = ext.manskiWorstCaseBounds;
        expect(lo).toBeGreaterThanOrEqual(0);
        expect(lo).toBeLessThanOrEqual(hi);
        expect(hi).toBeLessThanOrEqual(100);
        assertCloseTol(hi - lo, (1 - row.target_coverage) * 100, `${label}.widthFormula`);

        if (row.target_coverage === 0) {
          expect(Number.isNaN(ext.scoreAvailable)).toBe(true);
          expect(res.scoreRenormalized).toBeNull();
          assertCloseTol(lo, 0, `${label}.c0.lo`);
          assertCloseTol(hi, 100, `${label}.c0.hi`);
        } else {
          assertCloseTol(lo, row.theoretical_manski_bounds[0], `${label}.theoLo`);
          assertCloseTol(hi, row.theoretical_manski_bounds[1], `${label}.theoHi`);
        }

        if (row.target_coverage === 1) {
          assertCloseTol(lo, ext.scoreAvailable, `${label}.collapseLo`);
          assertCloseTol(hi, ext.scoreAvailable, `${label}.collapseHi`);
        }

        const list = byS.get(row.theoretical_s_param) ?? [];
        list.push({ cov: row.target_coverage, lower: lo });
        byS.set(row.theoretical_s_param, list);
      }

      for (const [, rows] of byS.entries()) {
        const sorted = [...rows].sort((a, b) => a.cov - b.cov);
        for (let i = 1; i < sorted.length; i += 1) {
          const curRow = mustExist(sorted[i], 'sorted[i]');
          const prevRow = mustExist(sorted[i - 1], 'sorted[i - 1]');
          expect(curRow.lower + 1e-12).toBeGreaterThanOrEqual(prevRow.lower);
        }
      }
    });

    it('A3 (GV 6.4): aplica cobertura efectiva intra-pilar w_j * cov_j sin sobreestimación ni doble penalización', () => {
      const { single_partial_m, two_pillars_partial_m_complete_s, unequal_subweights_m_and_d } =
        REF.gv_6_4_intra_pillar_coverage;

      const resSingle = computeIass(single_partial_m.features as unknown as IassFeatures);
      assertIassMatchesOracle(resSingle, single_partial_m.expected, 'GV6.4.singlePartialM');
      assertCloseTol(resSingle.dataCoverage, 0.15, 'GV6.4.effectiveWeightM');
      assertCloseTol(resSingle.scoreConservative, 12.0, 'GV6.4.manskiLower12');

      const resTwo = computeIass(two_pillars_partial_m_complete_s.features as unknown as IassFeatures);
      assertIassMatchesOracle(resTwo, two_pillars_partial_m_complete_s.expected, 'GV6.4.twoPillars');

      const resUnequal = computeIass(unequal_subweights_m_and_d.features as unknown as IassFeatures);
      assertIassMatchesOracle(resUnequal, unequal_subweights_m_and_d.expected, 'GV6.4.unequalSubweights');
    });

    it('A4 (GV 6.6): control negativo EX_DIVIDEND_REGULAR cumple propiedad anti-inflación ante pérdida progresiva de evidencia', () => {
      const steps = REF.gv_6_6_ex_dividend_regular_negative_control.progression;
      let prevLower = Number.POSITIVE_INFINITY;

      for (const step of steps) {
        const res = computeIass(step.features as unknown as IassFeatures);
        assertIassMatchesOracle(res, step.expected, `GV6.6.${step.step_id}`);
        expect(res.scoreConservative).toBeLessThanOrEqual(prevLower + TOL);
        prevLower = res.scoreConservative;
      }
      expect(prevLower).toBe(0);
    });

    it('A5 (GV 6.10 & Sección 4.8/4.11): casos degenerados A/B y piso explícito de applicableCoverage en classifyIassTier', () => {
      const caseA = REF.gv_6_10_invalid_and_edge_cases.iass_case_a_all_applicable_missing;
      const resA = computeIass(caseA.features as unknown as IassFeatures);
      assertIassMatchesOracle(resA, caseA.expected, 'CaseA');

      const caseB = REF.gv_6_10_invalid_and_edge_cases.iass_case_b_none_applicable;
      const resB = computeIass(caseB.features as unknown as IassFeatures);
      assertIassMatchesOracle(resB, caseB.expected, 'CaseB');

      const zeroObs = REF.gv_6_10_invalid_and_edge_cases.iass_genuine_zero_observations;
      const resZero = computeIass(zeroObs.features as unknown as IassFeatures);
      assertIassMatchesOracle(resZero, zeroObs.expected, 'GenuineZeroIass');

      // Explicit applicableCoverage floor & validScoreAvailable guard in classifyIassTier
      const cfgWithFloor = { ...DEFAULT_IASS_CONFIG, minApplicableCoverage: 0.65 };
      expect(classifyIassTier(50, 0.60, cfgWithFloor, 83.33)).toBe('INSUFFICIENT_DATA');
      expect(classifyIassTier(50, 0.65, cfgWithFloor, 76.92)).toBe('TIER_2');
      expect(classifyIassTier(75, Number.NaN, DEFAULT_IASS_CONFIG, 75)).toBe('INSUFFICIENT_DATA');
      expect(classifyIassTier(75, 0.80, DEFAULT_IASS_CONFIG, Number.NaN)).toBe('INSUFFICIENT_DATA');
    });
  });

  describe('Grupo B — Integridad de Perfiles (BYMA_LITE vs MISSING vs STALE)', () => {
    it('B1 (GV 6.5 & 6.10): distingue D=NOT_SUPPORTED (BYMA_LITE) de D=MISSING y D=STALE sin usar caché residual', () => {
      const { byma_lite_not_supported, derivatives_applicable_missing } = REF.gv_6_5_byma_lite_vs_d_missing;

      const resLite = computeIass(byma_lite_not_supported.features as unknown as IassFeatures);
      const resMissing = computeIass(derivatives_applicable_missing.features as unknown as IassFeatures);

      assertIassMatchesOracle(resLite, byma_lite_not_supported.expected, 'GV6.5.BYMA_LITE');
      assertIassMatchesOracle(resMissing, derivatives_applicable_missing.expected, 'GV6.5.D_MISSING');

      // Identical observed evidence, distinct Manski uncertainty relative to W_applicable
      assertCloseTol(resLite.dataCoverage, 0.70, 'BYMA_LITE.systemCoverage');
      assertCloseTol(resMissing.dataCoverage, 0.70, 'D_MISSING.systemCoverage');
      expect(resLite.scoreConservative).toBeGreaterThan(resMissing.scoreConservative);

      const staleCase = REF.gv_6_10_invalid_and_edge_cases.iass_stale_pillar_d;
      const resStale = computeIass(staleCase.features as unknown as IassFeatures);
      assertIassMatchesOracle(resStale, staleCase.expected, 'GV6.10.StaleD');
      expect(resStale.degradationReasons).toContain('PILLAR_D_STALE');

      const residualCase = REF.gv_6_10_invalid_and_edge_cases.iass_not_supported_ignores_residual_cache;
      const resResidual = computeIass(residualCase.features as unknown as IassFeatures);
      assertIassMatchesOracle(resResidual, residualCase.expected, 'GV6.10.ResidualCacheIgnored');
      assertCloseTol(resResidual.scoreConservative, resLite.scoreConservative, 'ResidualIgnoredEqualsCleanLite');
    });

    it('B2: propaga BYMA_LITE vs BYMA_DERIVATIVES desde InstitutionalAvwapRuntime hacia IASS y Confluence', async () => {
      const bars = buildSyntheticTradingBars(Date.UTC(2026, 0, 2, 14, 30, 0) / 1000, 40, 100);
      const lastBar = mustExist(bars[bars.length - 1], 'lastBar');
      const rt = new InstitutionalAvwapRuntime({
        historicalService: null,
        catalystProvider: null,
        nowMsFn: () => lastBar.time * 1000,
      });

      // BYMA:MIRG -> BYMA without listed options (BYMA_LITE) vs BYMA:GGAL -> BYMA with listed options (BYMA_DERIVATIVES)
      const diagLite = await rt.hydrateSymbol('BYMA:MIRG', { bars1d: bars });
      const diagDerivs = await rt.hydrateSymbol('BYMA:GGAL', { bars1d: bars });

      const ytdLite = mustExist(
        diagLite.committedAnchors.find((a) => a.family === 'CALENDAR_YTD'),
        'ytdLite',
      );
      const ytdDerivs = mustExist(
        diagDerivs.committedAnchors.find((a) => a.family === 'CALENDAR_YTD'),
        'ytdDerivs',
      );
      expect(ytdLite).toBeDefined();
      expect(ytdDerivs).toBeDefined();

      const liteIass = ytdLite.iass as unknown as {
        readonly applicableCoverage: number;
        readonly systemCoverage: number;
        readonly pillarAvailability: Readonly<Record<string, string>>;
      };
      const derivsIass = ytdDerivs.iass as unknown as {
        readonly applicableCoverage: number;
        readonly systemCoverage: number;
        readonly pillarAvailability: Readonly<Record<string, string>>;
      };

      expect(liteIass.pillarAvailability['D']).toBe('NOT_SUPPORTED');
      expect(derivsIass.pillarAvailability['D']).toBe('MISSING');
      expect(liteIass.applicableCoverage).toBeGreaterThan(derivsIass.applicableCoverage);
      assertCloseTol(liteIass.systemCoverage, derivsIass.systemCoverage, 'SameSystemCoverage');

      const sharedCtx = {
        asOfUtcSec: lastBar.time,
        spot: lastBar.close,
        atr14: 2.5,
        dollarVol20d: 10_000_000,
        netGex: null,
        callWallStrike: null,
        putWallStrike: null,
        zeroGamma: null,
        vpPoc: lastBar.close,
        vpVah: lastBar.close + 1,
        vpVal: lastBar.close - 1,
        vpHvns: [lastBar.close],
        vpLvns: [lastBar.close],
        cvdAbsorptionScore: 0.5,
        cvdDirectionalAlignment: 0.5,
        bucketRvolZ: 1.5,
        contango: null,
        spyIv30dDec: null,
        bars1d: bars,
      };
      rt.updateMarketContext('BYMA:MIRG', sharedCtx);
      rt.updateMarketContext('BYMA:GGAL', sharedCtx);

      const snapLite = rt.getSnapshotContext('BYMA:MIRG', '1D') as unknown as {
        readonly derivativesSupported: boolean;
        readonly bounceApplicableCoverage: number | null;
        readonly bounceConfluenceScore: number | null;
      };
      const snapDerivs = rt.getSnapshotContext('BYMA:GGAL', '1D') as unknown as {
        readonly derivativesSupported: boolean;
        readonly bounceApplicableCoverage: number | null;
        readonly bounceConfluenceScore: number | null;
      };

      expect(snapLite.derivativesSupported).toBe(false);
      expect(snapDerivs.derivativesSupported).toBe(true);
      assertCloseTol(snapLite.bounceApplicableCoverage as number, 1.0, 'SnapLite.bounceAppCov');
      assertCloseTol(snapDerivs.bounceApplicableCoverage as number, 0.6, 'SnapDerivs.bounceAppCov');
      expect((snapLite.bounceConfluenceScore ?? 0)).toBeGreaterThan(snapDerivs.bounceConfluenceScore ?? 0);
    });
  });

  describe('Grupo C — Confluencia Espacial, Denominadores y Polaridad Neutral', () => {
    it('C1 (GV 6.8): ajusta denominadores independientes de bounce (0.60 vs 1.00) y breakout (0.65 vs 1.00)', () => {
      const g = REF.gv_6_8_confluence_denominators;
      for (const [key, item] of Object.entries(g)) {
        const res = computeConfluenceContext(item.input as unknown as ConfluenceContextInput);
        assertConfluenceMatchesOracle(res, item.expected, `GV6.8.${key}`);
      }
    });

    it('C2 (GV 6.9): aplica polaridad NEUTRAL simétrica por omisión y preserva 0.85 en LONG/SHORT explícitos', () => {
      const p = REF.gv_6_9_neutral_polarity;
      const omittedCase = mustExist(p['omitted'], 'omitted');
      const neutralCase = mustExist(p['explicit_neutral'], 'explicit_neutral');
      const swappedCase = mustExist(p['swapped_walls_neutral'], 'swapped_walls_neutral');
      const onlyCallCase = mustExist(p['only_call_wall'], 'only_call_wall');
      const onlyPutCase = mustExist(p['only_put_wall'], 'only_put_wall');
      const bothAbsentCase = mustExist(p['both_walls_absent'], 'both_walls_absent');
      const expLongCase = mustExist(p['explicit_long'], 'explicit_long');
      const expShortCase = mustExist(p['explicit_short'], 'explicit_short');

      const omitted = computeConfluenceContext(omittedCase.input as unknown as ConfluenceContextInput);
      const neutral = computeConfluenceContext(neutralCase.input as unknown as ConfluenceContextInput);
      const swapped = computeConfluenceContext(swappedCase.input as unknown as ConfluenceContextInput);
      const onlyCall = computeConfluenceContext(onlyCallCase.input as unknown as ConfluenceContextInput);
      const onlyPut = computeConfluenceContext(onlyPutCase.input as unknown as ConfluenceContextInput);
      const bothAbsent = computeConfluenceContext(bothAbsentCase.input as unknown as ConfluenceContextInput);
      const expLong = computeConfluenceContext(expLongCase.input as unknown as ConfluenceContextInput);
      const expShort = computeConfluenceContext(expShortCase.input as unknown as ConfluenceContextInput);

      assertConfluenceMatchesOracle(omitted, omittedCase.expected, 'GV6.9.omitted');
      assertConfluenceMatchesOracle(neutral, neutralCase.expected, 'GV6.9.neutral');
      assertConfluenceMatchesOracle(swapped, swappedCase.expected, 'GV6.9.swapped');
      assertConfluenceMatchesOracle(onlyCall, onlyCallCase.expected, 'GV6.9.onlyCall');
      assertConfluenceMatchesOracle(onlyPut, onlyPutCase.expected, 'GV6.9.onlyPut');
      assertConfluenceMatchesOracle(bothAbsent, bothAbsentCase.expected, 'GV6.9.bothAbsent');
      assertConfluenceMatchesOracle(expLong, expLongCase.expected, 'GV6.9.expLong');
      assertConfluenceMatchesOracle(expShort, expShortCase.expected, 'GV6.9.expShort');

      // Omitted === NEUTRAL === Swapped, and strictly greater than legacy implicit LONG (0.85 attenuation)
      assertCloseTol(omitted.bounceConfluenceScore, neutral.bounceConfluenceScore, 'omitted==neutral');
      assertCloseTol(neutral.bounceConfluenceScore, swapped.bounceConfluenceScore, 'swapSymmetry');
      expect(omitted.bounceConfluenceScore).toBeGreaterThan(expLong.bounceConfluenceScore + 1.0);
    });

    it('C3 (GV 6.10): preserva guardas numéricas ATR14/AVWAP, HardMax VP, ceros genuinos e ignora derivados residuales si derivativesSupported=false', () => {
      for (const item of REF.gv_6_10_invalid_and_edge_cases.confluence_invalid_guards) {
        const rawInp = { ...item.input };
        if (item.non_finite_field === 'atr14') rawInp['atr14'] = Number.NaN;
        if (item.non_finite_field === 'avwapPrice') rawInp['avwapPrice'] = Number.NaN;
        const res = computeConfluenceContext(rawInp as unknown as ConfluenceContextInput);
        assertConfluenceMatchesOracle(res, item.expected, `GV6.10.${item.case_id}`);
      }

      const residual = REF.gv_6_10_invalid_and_edge_cases.confluence_not_supported_ignores_residual_cache;
      const resResidual = computeConfluenceContext(residual.input as unknown as ConfluenceContextInput);
      assertConfluenceMatchesOracle(resResidual, residual.expected, 'GV6.10.confResidualIgnored');

      const genuineZero = REF.gv_6_10_invalid_and_edge_cases.confluence_genuine_zero_observations;
      const resZero = computeConfluenceContext(genuineZero.input as unknown as ConfluenceContextInput);
      assertConfluenceMatchesOracle(resZero, genuineZero.expected, 'GV6.10.confGenuineZero');

      // HardMax check: max(POC, VAH, VAL, HVN)
      const hardMax = computeConfluenceContext({
        avwapPrice: 100,
        spotPrice: 100,
        atr14: 2,
        dollarVol20d: 1_000_000,
        vpPoc: 110,
        vpVah: 112,
        vpVal: 90,
        vpHvns: [100], // exact match -> K_hvn = 1.0 -> HardMax = 1.0
        cvdAbsorptionScore: 0,
        derivativesSupported: false,
      });
      assertCloseTol(hardMax.bounceConfluenceScore, (100 * 0.35) / 0.60, 'HardMaxPreserved');
    });
  });

  describe('Grupo D — Integración de sigmaHybrid en Runtime y Exportador', () => {
    it('D1 (GV 6.7): evalúa bandas +-2sigma y +-2.5sigma con invariancia exacta de bounce/breakout scores', () => {
      const cases = REF.gv_6_7_sigma_hybrid_activation.cases;
      for (const c of cases) {
        const inp = { ...c.input };
        if (c.sigma_hybrid_non_finite === 'NaN') {
          inp['sigmaHybrid'] = Number.NaN;
        }
        const res = computeConfluenceContext(inp as unknown as ConfluenceContextInput);
        assertConfluenceMatchesOracle(res, c.expected, `GV6.7.${c.case_id}`);
      }

      // Score invariance check when varying only sigmaHybrid on identical inputs
      const baseSameWall: ConfluenceContextInput = {
        avwapPrice: 100,
        spotPrice: 100,
        atr14: 2,
        polarity: 'NEUTRAL',
        dollarVol20d: 1_000_000,
        netGex: 10_000,
        contango: 0.1,
        callWall: 104,
        vpPoc: 99.5,
        vpLvns: [98],
        cvdAbsorptionScore: 0.6,
        cvdDirectionalAlignment: 0.55,
        bucketRvolZ: 1.2,
      };
      const withoutSigma = computeConfluenceContext(baseSameWall);
      const withSigma = computeConfluenceContext({ ...baseSameWall, sigmaHybrid: 2 });
      expect(withoutSigma.meanReversionContextActive).toBe(false);
      expect(withSigma.meanReversionContextActive).toBe(true);
      expect(withSigma.bounceConfluenceScore).toBe(withoutSigma.bounceConfluenceScore);
      expect(withSigma.breakoutConfluenceScore).toBe(withoutSigma.breakoutConfluenceScore);
    });

    it('D2: getSnapshotContext resuelve sigmaHybrid del ancla principal ANTES de computeConfluenceContext y coincide con getOptionsExportPayload; sin ancla elegible no fabrica bandas', async () => {
      const bars = buildSyntheticTradingBars(Date.UTC(2026, 0, 2, 14, 30, 0) / 1000, 35, 100);
      const lastBar = mustExist(bars[bars.length - 1], 'lastBar');
      const rt = new InstitutionalAvwapRuntime({
        historicalService: null,
        catalystProvider: null,
        nowMsFn: () => lastBar.time * 1000,
      });

      const diag = await rt.hydrateSymbol('SPY', { bars1d: bars });
      const primary = mustExist(diag.committedAnchors[0], 'primary');
      expect(primary).toBeDefined();

      const wOut = getWelfordOutput(primary.committedState);
      const expectedBands = computeHybridBands({
        avwapMu: wOut.vwap,
        welfordSd: wOut.stdDev,
        elapsedTradingDays: primary.elapsedTradingDays,
        orIvXern20dDec: null,
        tau0: 2.0,
      });
      expect(expectedBands.sigmaHybrid).toBeGreaterThan(0.5);

      // Place callWall exactly on upper2 = AVWAP + 2 * sigmaHybrid (well outside 0.25 * ATR14 from AVWAP center)
      const atr14 = 1.0;
      expect(2 * expectedBands.sigmaHybrid).toBeGreaterThan(0.25 * atr14 + 0.5);

      rt.updateMarketContext('SPY', {
        asOfUtcSec: lastBar.time,
        spot: primary.committedState.mean,
        atr14,
        dollarVol20d: 20_000_000_000,
        netGex: 250_000_000,
        callWallStrike: expectedBands.upper2,
        putWallStrike: null,
        zeroGamma: primary.committedState.mean - 2,
        vpPoc: primary.committedState.mean - 3,
        vpVah: null,
        vpVal: null,
        vpHvns: [],
        vpLvns: [primary.committedState.mean - 2],
        cvdAbsorptionScore: 0.65,
        cvdDirectionalAlignment: 0.55,
        bucketRvolZ: 1.3,
        contango: 0.15,
        spyIv30dDec: 0.19,
        bars1d: bars,
      });

      const snap = rt.getSnapshotContext('SPY', '1D');
      const expPayload = rt.getOptionsExportPayload('SPY', '1D');
      expect(snap).not.toBeNull();
      expect(expPayload).not.toBeNull();
      expect(snap?.meanReversionContextActive).toBe(true);
      expect(expPayload?.activeAnchors[0]?.confluence.meanReversionContextActive).toBe(true);
      assertCloseTol(
        snap?.bounceConfluenceScore as number,
        expPayload?.activeAnchors[0]?.confluence.bounceConfluenceScore as number,
        'SnapshotMatchesExporterBounce',
      );

      // No eligible anchor case: move spot 50 ATR away so top-down bound rejects all anchors
      const farSpot = primary.committedState.mean + 50;
      rt.updateMarketContext('SPY', {
        asOfUtcSec: lastBar.time,
        spot: farSpot,
        atr14: 1.0,
        dollarVol20d: 20_000_000_000,
        netGex: 250_000_000,
        callWallStrike: farSpot, // even with callWall == spot, no eligible anchor -> must NOT activate mean reversion!
        putWallStrike: farSpot - 1,
        zeroGamma: farSpot,
        vpPoc: farSpot,
        vpVah: farSpot,
        vpVal: farSpot,
        vpHvns: [farSpot],
        vpLvns: [farSpot],
        cvdAbsorptionScore: 0.65,
        cvdDirectionalAlignment: 0.55,
        bucketRvolZ: 1.3,
        contango: 0.15,
        spyIv30dDec: 0.19,
        bars1d: bars,
      });

      const noAnchorSnap = rt.getSnapshotContext('SPY', '1D');
      expect(noAnchorSnap).not.toBeNull();
      expect(noAnchorSnap?.anchors.every((a) => !a.visibleOnChart)).toBe(true);
      expect(noAnchorSnap?.meanReversionContextActive).toBe(false);
      expect(noAnchorSnap?.polarity).toBe('NEUTRAL');
    });
  });

  describe('Grupo E — Integración de Candidatos sin Fallbacks Silenciosos ni Bypasses', () => {
    it('E1: addCandidate no imputa gapAtr=0.25 ni rvolZ=1.0 (Phi(1.0)) cuando faltan datos y serializa DTO limpiamente', async () => {
      // Bar 0 is 2026-01-02 (CALENDAR_YTD at anchorIdx=0: no prevBar for gapAtr, <20 bars for rvolZ)
      const bars = buildSyntheticTradingBars(Date.UTC(2026, 0, 2, 14, 30, 0) / 1000, 10, 150);
      const lastBar = mustExist(bars[bars.length - 1], 'lastBar');
      const rt = new InstitutionalAvwapRuntime({
        historicalService: null,
        catalystProvider: null,
        nowMsFn: () => lastBar.time * 1000,
      });

      const diag = await rt.hydrateSymbol('AAPL', { bars1d: bars });
      const ytd = mustExist(
        diag.committedAnchors.find((a) => a.family === 'CALENDAR_YTD'),
        'ytd',
      );
      expect(ytd).toBeDefined();

      // Must NOT inject rvolZ = 1.0 -> normCdf(1.0) ~= 0.841344746 or gapAtr = 0.25 -> tanh(0.25/1.5)
      expect(ytd.iass.componentScores['M_rvol']).toBeNull();
      expect(ytd.iass.componentScores['M_rvol']).not.toBeCloseTo(normCdf(1.0), 6);
      expect(ytd.iass.componentScores['S_gap']).toBeNull();
      assertCloseTol(ytd.iass.componentCoverage.M, 0.0, 'YTD.bar0.covM');
      assertCloseTol(ytd.iass.componentCoverage.S, 0.5, 'YTD.bar0.covS');
      // Only F (0.20 * 1.0 = 0.20) + S_disp (0.20 * 0.5 = 0.10) = 0.30 observed!
      assertCloseTol(ytd.iass.dataCoverage, 0.30, 'YTD.bar0.dataCoverage');

      rt.updateMarketContext('AAPL', {
        asOfUtcSec: lastBar.time,
        spot: lastBar.close,
        atr14: 2.0,
        dollarVol20d: 50_000_000,
        netGex: null,
        callWallStrike: null,
        putWallStrike: null,
        zeroGamma: null,
        vpPoc: lastBar.close,
        vpVah: lastBar.close + 1,
        vpVal: lastBar.close - 1,
        vpHvns: [lastBar.close],
        vpLvns: [lastBar.close],
        cvdAbsorptionScore: 0.5,
        cvdDirectionalAlignment: 0.5,
        bucketRvolZ: null,
        contango: null,
        spyIv30dDec: null,
        bars1d: bars,
      });

      const snap = rt.getSnapshotContext('AAPL', '1D');
      expect(snap).not.toBeNull();
      const rawJson = JSON.stringify(snap);
      expect(rawJson).not.toContain('NaN');
      expect(rawJson).not.toContain('Infinity');
      expect(snap?.anchors.length).toBeGreaterThanOrEqual(1);
      expect(snap?.anchors[0]?.series.length).toBe(bars.length);
    });

    it('E2: elimina el bypass ad-hoc componentCoverage.D === 0 para familias con minIassConservative=55', async () => {
      // Build 90 bars crossing Q1 -> Q2 so CALENDAR_QTD (minIassConservative = 55) has >=20 prior bars for causal RVOL & prevBar
      const bars: Bar[] = [];
      let curSec = Date.UTC(2026, 1, 2, 14, 30, 0) / 1000;
      for (let i = 0; i < 65; i += 1) {
        const prevItem = bars[bars.length - 1];
        const isQ2Open =
          new Date(curSec * 1000).getUTCMonth() === 3 &&
          (prevItem === undefined || new Date(prevItem.time * 1000).getUTCMonth() < 3);
        const prevClose = prevItem !== undefined ? prevItem.close : 100;
        const open = isQ2Open ? prevClose + 4.0 : prevClose + 0.1;
        const close = isQ2Open ? open + 5.0 : open + 0.2;
        const high = close + 0.5;
        const low = open - 0.5;
        bars.push({
          time: curSec,
          open,
          high,
          low,
          close,
          volume: isQ2Open ? 8_000_000 : 1_000_000 + (i % 3) * 50_000,
          vw: (high + low + close) / 3,
        });
        curSec += 86_400;
        const dow = new Date(curSec * 1000).getUTCDay();
        if (dow === 6) curSec += 2 * 86_400;
        else if (dow === 0) curSec += 86_400;
      }

      const lastQ2Bar = mustExist(bars[bars.length - 1], 'lastQ2Bar');
      const rt = new InstitutionalAvwapRuntime({
        historicalService: null,
        catalystProvider: null,
        nowMsFn: () => lastQ2Bar.time * 1000,
      });

      // US_OPRA symbol without ORATS bundle -> D is APPLICABLE & MISSING (W_obs <= 0.55 -> scoreConservative < 55) -> QTD MUST NOT bypass!
      const diagUsMissingD = await rt.hydrateSymbol('MSFT', { bars1d: bars });
      expect(diagUsMissingD.committedAnchors.some((a) => a.family === 'CALENDAR_QTD')).toBe(false);

      // BYMA_LITE symbol -> D is NOT_SUPPORTED (W_applicable = 0.70) -> QTD evaluated without D structural penalty
      const diagBymaLite = await rt.hydrateSymbol('BYMA:MIRG', { bars1d: bars });
      const qtdLite = diagBymaLite.committedAnchors.find((a) => a.family === 'CALENDAR_QTD');
      expect(qtdLite).toBeDefined();
      expect((qtdLite?.iass.scoreConservative ?? 0)).toBeGreaterThanOrEqual(55);
    });
  });

  describe('Grupo F — Reproducibilidad e Independencia del Oráculo Python', () => {
    it('F1: regenera byte-a-byte el fixture JSON estándar (allow_nan=False) sin importar código TypeScript', () => {
      const pySource = readFileSync(GENERATOR_PATH, 'utf-8');
      expect(pySource).toContain('allow_nan=False');
      expect(pySource).not.toMatch(/from\s+src|import\s+ts|node\s+|tsx\s+/i);

      const beforeRaw = readFileSync(FIXTURE_PATH, 'utf-8');
      expect(beforeRaw).not.toMatch(/(?<!")\b(?:NaN|Infinity|-Infinity)\b(?!")/);
      const hashBefore = createHash('sha256').update(beforeRaw, 'utf-8').digest('hex');

      execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });
      const afterRaw = readFileSync(FIXTURE_PATH, 'utf-8');
      const hashAfter = createHash('sha256').update(afterRaw, 'utf-8').digest('hex');

      expect(hashAfter).toBe(hashBefore);
    });
  });
});
