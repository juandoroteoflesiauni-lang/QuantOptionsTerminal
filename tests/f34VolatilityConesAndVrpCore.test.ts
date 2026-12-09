import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeCausalVolatilityCones,
  computeCausalVolatilityConesSeries,
  computeDailyOhlcVarianceSeries,
  computeRollingWindowVolatilities,
  CONE_HORIZONS,
  evaluateCausalHarForecast,
  evaluateCausalHarForecastSeries,
  evaluateVrpAlignment,
  toCausalVolatilityConesDto,
  toDailyOhlcVariancePointDto,
  toDtoNullable,
  toHarForecastDto,
  toRollingWindowVolatilityPointDto,
  toVrpAlignmentDto,
  TRADING_DAYS_PER_YEAR,
  VOLATILITY_CONTEXT_GOVERNANCE,
  VOLATILITY_EXPERIMENTAL_GOVERNANCE,
  VOLATILITY_HORIZONS,
  type CausalVolatilityConeHorizon,
  type CausalVolatilityConesDto,
  type CausalVolatilityConesOptions,
  type CausalVolatilityConesSnapshot,
  type DailyOhlcVariancePoint,
  type DailyOhlcVariancePointDto,
  type HarForecastConfig,
  type HarForecastDto,
  type HarForecastResult,
  type RollingWindowVolatilityPoint,
  type RollingWindowVolatilityPointDto,
  type VolatilityBarInput,
  type VolatilityRegime,
  type VrpAlignmentDto,
  type VrpAlignmentInput,
} from '../src/core/volatility/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures/dr1_volatility_vrp_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools/gen_dr1_volatility_vrp_fixture.py');
const CORE_VOLATILITY_DIR = path.resolve(REPO_ROOT, 'src/core/volatility');
const TOLERANCE = 1e-9;
const JSON_FORBIDDEN_NUMERIC_RE = /\bNaN\b|\bInfinity\b|-Infinity/;
const FORBIDDEN_ALIAS_RE = new RegExp(['ka', 'ppa'].join(''), 'i');

interface FixtureEstimatorCase {
  readonly bars: readonly VolatilityBarInput[];
  readonly rollingWindow: number;
  readonly expectedDailyVariances: readonly DailyOhlcVariancePointDto[];
  readonly expectedRollingVolatilities: readonly RollingWindowVolatilityPointDto[];
}

interface FixtureHarForecastCase {
  readonly bars: readonly VolatilityBarInput[];
  readonly config: HarForecastConfig;
  readonly expected: HarForecastDto;
}

interface FixtureHarTruncationCase {
  readonly bars: readonly VolatilityBarInput[];
  readonly config: HarForecastConfig;
  readonly truncationIndices: readonly number[];
  readonly expectedSeries: readonly HarForecastDto[];
}

interface FixtureConeCase {
  readonly bars: readonly VolatilityBarInput[];
  readonly options: CausalVolatilityConesOptions;
  readonly expected: CausalVolatilityConesDto;
}

interface FixtureVrpCase {
  readonly input: VrpAlignmentInput;
  readonly expected: VrpAlignmentDto;
}

interface VolatilityVrpReferenceFixture {
  readonly schemaVersion: 'dr1-volatility-vrp-reference-v1';
  readonly generator: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly estimatorCases: Readonly<Record<string, FixtureEstimatorCase>>;
    readonly harForecastCases: Readonly<Record<string, FixtureHarForecastCase>>;
    readonly harTruncationCase: FixtureHarTruncationCase;
    readonly coneCases: Readonly<Record<string, FixtureConeCase>>;
    readonly vrpCases: Readonly<Record<string, FixtureVrpCase>>;
  };
}

interface ParityStats {
  maxAbsDiff: number;
  scalarComparisons: number;
}

const committedFixtureBytes = readFileSync(FIXTURE_PATH);
const fixture = JSON.parse(committedFixtureBytes.toString('utf8')) as VolatilityVrpReferenceFixture;

function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    if (Array.isArray(obj)) {
      for (const item of obj) {
        deepFreeze(item);
      }
    } else {
      for (const value of Object.values(obj as Record<string, unknown>)) {
        deepFreeze(value);
      }
    }
  }
  return obj;
}

function compareDeepWithinTolerance(
  actual: unknown,
  expected: unknown,
  pathLabel: string,
  stats: ParityStats,
): void {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      expect(typeof actual, pathLabel).toBe('number');
      const actNum = actual as number;
      expect(Number.isFinite(actNum), pathLabel).toBe(true);
      expect(Object.is(actNum, -0), `${pathLabel} must not be -0`).toBe(false);
      const diff = Math.abs(actNum - expected);
      stats.scalarComparisons += 1;
      stats.maxAbsDiff = Math.max(stats.maxAbsDiff, diff);
      expect(
        diff,
        `${pathLabel}: actual=${String(actNum)} expected=${String(expected)} diff=${String(diff)}`,
      ).toBeLessThanOrEqual(TOLERANCE);
      return;
    }
    expect(actual, pathLabel).toEqual(expected);
    return;
  }

  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), pathLabel).toBe(true);
    const actArr = actual as readonly unknown[];
    expect(actArr.length, `${pathLabel}.length`).toBe(expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      compareDeepWithinTolerance(actArr[i], expected[i], `${pathLabel}[${String(i)}]`, stats);
    }
    return;
  }

  expect(actual !== null && typeof actual === 'object', pathLabel).toBe(true);
  const actRec = actual as Record<string, unknown>;
  const expRec = expected as Record<string, unknown>;
  expect(Object.keys(actRec).sort(), `${pathLabel} keys`).toEqual(Object.keys(expRec).sort());
  for (const key of Object.keys(expRec)) {
    compareDeepWithinTolerance(actRec[key], expRec[key], `${pathLabel}.${key}`, stats);
  }
}

function assertBitwiseNumberPair(actual: number, expected: number, label: string): void {
  expect(Number.isNaN(actual), `${label} NaN mask`).toBe(Number.isNaN(expected));
  expect(
    Object.is(actual, expected),
    `${label} Object.is(${String(actual)}, ${String(expected)})`,
  ).toBe(true);
}

function assertBitwiseDailyVariancePoint(
  actual: DailyOhlcVariancePoint,
  expected: DailyOhlcVariancePoint,
  label: string,
): void {
  assertBitwiseNumberPair(actual.timestampUtcSec, expected.timestampUtcSec, `${label}.ts`);
  assertBitwiseNumberPair(actual.ccSquaredReturn, expected.ccSquaredReturn, `${label}.ccSq`);
  assertBitwiseNumberPair(
    actual.overnightSquaredReturn,
    expected.overnightSquaredReturn,
    `${label}.onSq`,
  );
  assertBitwiseNumberPair(actual.parkinsonVar, expected.parkinsonVar, `${label}.pk`);
  assertBitwiseNumberPair(actual.garmanKlassVar, expected.garmanKlassVar, `${label}.gk`);
  assertBitwiseNumberPair(actual.rogersSatchellVar, expected.rogersSatchellVar, `${label}.rs`);
  assertBitwiseNumberPair(actual.gkWithOvernightVar, expected.gkWithOvernightVar, `${label}.gkOn`);
  expect(actual.isValidOhlc, `${label}.isValidOhlc`).toBe(expected.isValidOhlc);
}

function assertBitwiseRollingVolPoint(
  actual: RollingWindowVolatilityPoint,
  expected: RollingWindowVolatilityPoint,
  label: string,
): void {
  assertBitwiseNumberPair(actual.timestampUtcSec, expected.timestampUtcSec, `${label}.ts`);
  assertBitwiseNumberPair(actual.ccVolAnn, expected.ccVolAnn, `${label}.ccVolAnn`);
  assertBitwiseNumberPair(
    actual.parkinsonVolAnn,
    expected.parkinsonVolAnn,
    `${label}.parkinsonVolAnn`,
  );
  assertBitwiseNumberPair(
    actual.garmanKlassVolAnn,
    expected.garmanKlassVolAnn,
    `${label}.garmanKlassVolAnn`,
  );
  assertBitwiseNumberPair(
    actual.rogersSatchellVolAnn,
    expected.rogersSatchellVolAnn,
    `${label}.rogersSatchellVolAnn`,
  );
  assertBitwiseNumberPair(
    actual.yangZhangVolAnn,
    expected.yangZhangVolAnn,
    `${label}.yangZhangVolAnn`,
  );
  assertBitwiseNumberPair(
    actual.timeScaledVolAnn,
    expected.timeScaledVolAnn,
    `${label}.timeScaledVolAnn`,
  );
  expect(actual.governance).toEqual(VOLATILITY_CONTEXT_GOVERNANCE);
}

function assertBitwiseHarForecast(
  actual: HarForecastResult,
  expected: HarForecastResult,
  label: string,
): void {
  const numericFields: readonly [string, number, number][] = [
    ['asOfUtcSec', actual.asOfUtcSec, expected.asOfUtcSec],
    ['intercept', actual.intercept, expected.intercept],
    ['betaDaily', actual.betaDaily, expected.betaDaily],
    ['betaWeekly', actual.betaWeekly, expected.betaWeekly],
    ['betaMonthly', actual.betaMonthly, expected.betaMonthly],
    ['residualVariance', actual.residualVariance, expected.residualVariance],
    ['forecastDailyVariance', actual.forecastDailyVariance, expected.forecastDailyVariance],
    ['forecastVolAnn', actual.forecastVolAnn, expected.forecastVolAnn],
    ['rwBaselineDailyVariance', actual.rwBaselineDailyVariance, expected.rwBaselineDailyVariance],
    ['rwBaselineVolAnn', actual.rwBaselineVolAnn, expected.rwBaselineVolAnn],
  ];
  for (const [field, a, b] of numericFields) {
    assertBitwiseNumberPair(a, b, `${label}.${field}`);
  }
  expect(actual.status, `${label}.status`).toBe(expected.status);
  expect(actual.estimatorMode, `${label}.estimatorMode`).toBe(expected.estimatorMode);
  expect(actual.fitSampleSize, `${label}.fitSampleSize`).toBe(expected.fitSampleSize);
  expect(actual.reasonCodes, `${label}.reasonCodes`).toEqual(expected.reasonCodes);
  expect(actual.governance, `${label}.governance`).toEqual(VOLATILITY_EXPERIMENTAL_GOVERNANCE);
}

function assertBitwiseConeHorizon(
  actual: CausalVolatilityConeHorizon,
  expected: CausalVolatilityConeHorizon,
  label: string,
): void {
  expect(actual.horizonBars, `${label}.horizonBars`).toBe(expected.horizonBars);
  expect(actual.sampleCount, `${label}.sampleCount`).toBe(expected.sampleCount);
  assertBitwiseNumberPair(actual.currentVolAnn, expected.currentVolAnn, `${label}.currentVolAnn`);
  assertBitwiseNumberPair(actual.p10VolAnn, expected.p10VolAnn, `${label}.p10VolAnn`);
  assertBitwiseNumberPair(actual.p25VolAnn, expected.p25VolAnn, `${label}.p25VolAnn`);
  assertBitwiseNumberPair(actual.p50VolAnn, expected.p50VolAnn, `${label}.p50VolAnn`);
  assertBitwiseNumberPair(actual.p75VolAnn, expected.p75VolAnn, `${label}.p75VolAnn`);
  assertBitwiseNumberPair(actual.p90VolAnn, expected.p90VolAnn, `${label}.p90VolAnn`);
  assertBitwiseNumberPair(
    actual.percentileRank01,
    expected.percentileRank01,
    `${label}.percentileRank01`,
  );
  expect(actual.regime, `${label}.regime`).toBe(expected.regime);
  expect(actual.status, `${label}.status`).toBe(expected.status);
}

function assertBitwiseConesSnapshot(
  actual: CausalVolatilityConesSnapshot,
  expected: CausalVolatilityConesSnapshot,
  label: string,
): void {
  assertBitwiseNumberPair(actual.asOfUtcSec, expected.asOfUtcSec, `${label}.asOfUtcSec`);
  expect(actual.horizons.length, `${label}.horizons.length`).toBe(expected.horizons.length);
  for (let i = 0; i < expected.horizons.length; i += 1) {
    const actH = actual.horizons[i];
    const expH = expected.horizons[i];
    expect(actH).toBeDefined();
    expect(expH).toBeDefined();
    if (actH !== undefined && expH !== undefined) {
      assertBitwiseConeHorizon(actH, expH, `${label}.horizons[${String(i)}]`);
    }
  }
  expect(actual.governance).toEqual(VOLATILITY_CONTEXT_GOVERNANCE);
}

describe('Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core)', () => {
  it('regenera fixtures/dr1_volatility_vrp_reference.json byte-a-byte en os.tmpdir() sin mutar el repo', () => {
    expect(fixture.schemaVersion).toBe('dr1-volatility-vrp-reference-v1');
    expect(fixture.tolerance).toBe(TOLERANCE);
    expect(TRADING_DAYS_PER_YEAR).toBe(252);
    expect(VOLATILITY_HORIZONS).toEqual([2, 5, 10, 15]);
    expect(CONE_HORIZONS).toEqual([2, 5, 10, 15, 21, 60]);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qot-f34-'));
    const tmpOutPath = path.join(tmpDir, 'dr1_volatility_vrp_reference.json');
    try {
      execFileSync('python', [GENERATOR_PATH, '--out', tmpOutPath], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
        timeout: 15_000,
      });

      const regeneratedBytes = readFileSync(tmpOutPath);
      expect(Buffer.compare(committedFixtureBytes, regeneratedBytes)).toBe(0);

      const regeneratedText = regeneratedBytes.toString('utf8');
      expect(regeneratedText.includes('\r\n')).toBe(false);
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(regeneratedText)).toBe(false);
      expect(FORBIDDEN_ALIAS_RE.test(regeneratedText)).toBe(false);

      const parsedRegenerated = JSON.parse(regeneratedText) as VolatilityVrpReferenceFixture;
      const canonicalShaPy = execFileSync(
        'python',
        [
          '-c',
          [
            'import hashlib, json, sys',
            'doc = json.loads(open(sys.argv[1], encoding="utf-8").read())',
            'canon = json.dumps(doc["payload"], sort_keys=True, separators=(",", ":"), allow_nan=False)',
            'print(hashlib.sha256(canon.encode("utf-8")).hexdigest(), end="")',
          ].join('; '),
          tmpOutPath,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
      );
      const nodeFileSha = createHash('sha256').update(regeneratedBytes).digest('hex');
      const committedFileSha = createHash('sha256').update(committedFixtureBytes).digest('hex');
      expect(nodeFileSha).toBe(committedFileSha);
      expect(canonicalShaPy).toBe(fixture.payloadSha256);
      expect(parsedRegenerated.payloadSha256).toBe(fixture.payloadSha256);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cumple paridad <= 1e-9 en estimadores OHLC diarios, Yang-Zhang, timeScaled, saltos overnight y barras corruptas', () => {
    const stats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };

    for (const [caseName, entry] of Object.entries(fixture.payload.estimatorCases)) {
      const frozenBars = deepFreeze(structuredClone(entry.bars));
      const dailySeries = computeDailyOhlcVarianceSeries(frozenBars);
      const rollingSeries = computeRollingWindowVolatilities(frozenBars, entry.rollingWindow);

      const dailyDto = dailySeries.map(toDailyOhlcVariancePointDto);
      const rollingDto = rollingSeries.map(toRollingWindowVolatilityPointDto);

      compareDeepWithinTolerance(
        dailyDto,
        entry.expectedDailyVariances,
        `estimatorCases.${caseName}.daily`,
        stats,
      );
      compareDeepWithinTolerance(
        rollingDto,
        entry.expectedRollingVolatilities,
        `estimatorCases.${caseName}.rolling`,
        stats,
      );

      for (const rPt of rollingSeries) {
        expect(rPt.timestampUnit).toBe('UTC_SECONDS');
        expect(rPt.governance).toEqual(VOLATILITY_CONTEXT_GOVERNANCE);
      }
    }

    // Verificaciones explícitas de barras corruptas (high < low -> NaN en núcleo, null en DTO)
    const corruptCase = fixture.payload.estimatorCases['corrupted_ohlc_bars'];
    expect(corruptCase).toBeDefined();
    if (corruptCase !== undefined) {
      const rawCorrupt = computeDailyOhlcVarianceSeries(corruptCase.bars);
      const bar5 = rawCorrupt[5];
      const bar6 = rawCorrupt[6];
      expect(bar5?.isValidOhlc).toBe(false);
      expect(Number.isNaN(bar5?.parkinsonVar ?? 0)).toBe(true);
      expect(Number.isNaN(bar5?.garmanKlassVar ?? 0)).toBe(true);
      expect(Number.isNaN(bar5?.rogersSatchellVar ?? 0)).toBe(true);
      expect(Number.isNaN(bar5?.gkWithOvernightVar ?? 0)).toBe(true);

      // La barra siguiente tiene OHLC intradiario válido pero retorno interdiario inválido (NaN)
      expect(bar6?.isValidOhlc).toBe(true);
      expect(Number.isFinite(bar6?.parkinsonVar ?? Number.NaN)).toBe(true);
      expect(Number.isNaN(bar6?.ccSquaredReturn ?? 0)).toBe(true);
      expect(Number.isNaN(bar6?.overnightSquaredReturn ?? 0)).toBe(true);
      expect(Number.isNaN(bar6?.gkWithOvernightVar ?? 0)).toBe(true);
    }

    // Verificación explícita de rechazo de milisegundos >= 1e11
    const msCase = fixture.payload.estimatorCases['millisecond_timestamp_rejected'];
    expect(msCase).toBeDefined();
    if (msCase !== undefined) {
      const rawMs = computeDailyOhlcVarianceSeries(msCase.bars);
      expect(rawMs[3]?.isValidOhlc).toBe(false);
      expect(Number.isNaN(rawMs[3]?.timestampUtcSec ?? 0)).toBe(true);
    }

    expect(stats.scalarComparisons).toBeGreaterThan(250);
    expect(stats.maxAbsDiff).toBeLessThanOrEqual(TOLERANCE);
    console.log(
      `[F3-4 Estimators Parity] scalars=${String(stats.scalarComparisons)} maxAbsDiff=${stats.maxAbsDiff.toExponential(3)}`,
    );
  });

  it('cumple paridad <= 1e-9 en Log-HAR-RV (H in {2,5,10,15}, rolling 252, BYMA_LITE DEGRADED y ABSTAIN)', () => {
    const stats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };

    for (const [caseName, entry] of Object.entries(fixture.payload.harForecastCases)) {
      const frozenBars = deepFreeze(structuredClone(entry.bars));
      const frozenCfg = deepFreeze(structuredClone(entry.config));

      const res = evaluateCausalHarForecast(frozenBars, frozenCfg);
      const dto = toHarForecastDto(res);

      compareDeepWithinTolerance(dto, entry.expected, `harForecastCases.${caseName}`, stats);
      expect(res.timestampUnit).toBe('UTC_SECONDS');
      expect(res.governance).toEqual(VOLATILITY_EXPERIMENTAL_GOVERNANCE);

      const jsonText = JSON.stringify(dto);
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(jsonText)).toBe(false);
    }

    // Verificar ventana móvil capada a 252 pares en us_full_h5_rolling252
    const rolling252 = fixture.payload.harForecastCases['us_full_h5_rolling252'];
    expect(rolling252?.expected.fitSampleSize).toBe(252);
    expect(rolling252?.expected.status).toBe('VALID');

    // Verificar política honesta BYMA_LITE DEGRADED vs ABSTAIN
    const bymaDegraded = fixture.payload.harForecastCases['byma_lite_degraded'];
    expect(bymaDegraded?.expected.status).toBe('DEGRADED');
    expect(bymaDegraded?.expected.estimatorMode).toBe('BYMA_LITE_TIME_SCALED_PROXY');
    expect(bymaDegraded?.expected.intercept).toBeNull();
    expect(bymaDegraded?.expected.betaDaily).toBeNull();
    expect(bymaDegraded?.expected.forecastVolAnn).not.toBeNull();
    expect(bymaDegraded?.expected.reasonCodes).toContain('BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK');

    const bymaAbstain = fixture.payload.harForecastCases['byma_lite_abstain'];
    expect(bymaAbstain?.expected.status).toBe('ABSTAIN');
    expect(bymaAbstain?.expected.forecastVolAnn).toBeNull();
    expect(bymaAbstain?.expected.reasonCodes).toContain('ILLIQUID_BYMA_LITE_BLOCKED');

    // Serie completa de truncamiento
    const truncCase = fixture.payload.harTruncationCase;
    const fullSeriesDto = evaluateCausalHarForecastSeries(
      deepFreeze(structuredClone(truncCase.bars)),
      deepFreeze(structuredClone(truncCase.config)),
    ).map(toHarForecastDto);

    compareDeepWithinTolerance(fullSeriesDto, truncCase.expectedSeries, 'harTruncationSeries', stats);
    expect(stats.scalarComparisons).toBeGreaterThan(300);
    expect(stats.maxAbsDiff).toBeLessThanOrEqual(TOLERANCE);
    console.log(
      `[F3-4 Log-HAR-RV Parity] scalars=${String(stats.scalarComparisons)} maxAbsDiff=${stats.maxAbsDiff.toExponential(3)}`,
    );
  });

  it('cumple paridad <= 1e-9 en Conos Causales ({2,5,10,15,21,60}, 4 regímenes + INSUFFICIENT_HISTORY) y VRP', () => {
    const stats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };
    const observedRegimes = new Set<VolatilityRegime>();

    for (const [caseName, entry] of Object.entries(fixture.payload.coneCases)) {
      const frozenBars = deepFreeze(structuredClone(entry.bars));
      const frozenOpts = deepFreeze(structuredClone(entry.options));

      const snap = computeCausalVolatilityCones(frozenBars, frozenOpts);
      const dto = toCausalVolatilityConesDto(snap);

      compareDeepWithinTolerance(dto, entry.expected, `coneCases.${caseName}`, stats);
      expect(snap.timestampUnit).toBe('UTC_SECONDS');
      expect(snap.governance).toEqual(VOLATILITY_CONTEXT_GOVERNANCE);
      expect(snap.horizons.map((h) => h.horizonBars)).toEqual([2, 5, 10, 15, 21, 60]);

      for (const h of snap.horizons) {
        observedRegimes.add(h.regime);
        if (h.status === 'VALID' || h.status === 'DEGRADED') {
          expect(h.p10VolAnn).toBeLessThanOrEqual(h.p25VolAnn);
          expect(h.p25VolAnn).toBeLessThanOrEqual(h.p50VolAnn);
          expect(h.p50VolAnn).toBeLessThanOrEqual(h.p75VolAnn);
          expect(h.p75VolAnn).toBeLessThanOrEqual(h.p90VolAnn);
        }
      }
    }

    // Confirmar cobertura exhaustiva de los 4 regímenes + UNKNOWN (INSUFFICIENT_HISTORY)
    expect(observedRegimes.has('LOW_VOL')).toBe(true);
    expect(observedRegimes.has('NORMAL')).toBe(true);
    expect(observedRegimes.has('ELEVATED')).toBe(true);
    expect(observedRegimes.has('STRESS')).toBe(true);
    expect(observedRegimes.has('UNKNOWN')).toBe(true);

    const shortCone = fixture.payload.coneCases['insufficient_history_lt_60'];
    expect(
      shortCone?.expected.horizons.every(
        (h) => h.status === 'INSUFFICIENT_HISTORY' && h.regime === 'UNKNOWN' && h.p50VolAnn === null,
      ),
    ).toBe(true);

    // Alineación VRP
    for (const [caseName, entry] of Object.entries(fixture.payload.vrpCases)) {
      const frozenInput = deepFreeze(structuredClone(entry.input));
      const res = evaluateVrpAlignment(frozenInput);
      const dto = toVrpAlignmentDto(res);

      compareDeepWithinTolerance(dto, entry.expected, `vrpCases.${caseName}`, stats);
      expect(res.timestampUnit).toBe('UTC_SECONDS');
      expect(res.governance).toEqual(VOLATILITY_EXPERIMENTAL_GOVERNANCE);
    }

    expect(fixture.payload.vrpCases['valid_iv30_vs_h21']?.expected.status).toBe('VALID');
    expect(fixture.payload.vrpCases['valid_iv20_vs_h15']?.expected.status).toBe('VALID');
    expect(fixture.payload.vrpCases['degraded_iv30_vs_h2']?.expected.status).toBe('DEGRADED');
    expect(fixture.payload.vrpCases['degraded_iv30_vs_h2']?.expected.reasonCodes).toContain(
      'VRP_TENOR_MISMATCH_WARNING',
    );
    expect(fixture.payload.vrpCases['not_supported_byma_lite']?.expected.status).toBe(
      'NOT_SUPPORTED',
    );
    expect(fixture.payload.vrpCases['not_supported_byma_lite']?.expected.reasonCodes).toContain(
      'BYMA_LITE_NO_IV_SURFACE',
    );
    expect(fixture.payload.vrpCases['abstain_missing_implied_vol']?.expected.status).toBe('ABSTAIN');
    expect(fixture.payload.vrpCases['abstain_missing_implied_vol']?.expected.reasonCodes).toContain(
      'MISSING_IMPLIED_VOL',
    );

    expect(stats.maxAbsDiff).toBeLessThanOrEqual(TOLERANCE);
    console.log(
      `[F3-4 Cones & VRP Parity] scalars=${String(stats.scalarComparisons)} maxAbsDiff=${stats.maxAbsDiff.toExponential(3)}`,
    );
  });

  it('supera la prueba estricta de truncamiento causal y perturbación futura bit-a-bit (Object.is)', () => {
    const truncCase = fixture.payload.harTruncationCase;
    const baseBars = truncCase.bars;
    const harCfg = truncCase.config;
    const coneOpts: CausalVolatilityConesOptions = { universe: 'US_FULL' };

    const fullDaily = computeDailyOhlcVarianceSeries(baseBars);
    const fullRolling = computeRollingWindowVolatilities(baseBars, 20);
    const fullHar = evaluateCausalHarForecastSeries(baseBars, harCfg);
    const fullCones = computeCausalVolatilityConesSeries(baseBars, coneOpts);

    for (const cutIdx of truncCase.truncationIndices) {
      const slicedBars = deepFreeze(structuredClone(baseBars.slice(0, cutIdx + 1)));

      // Copia completa con perturbación extrema en barras futuras t + 1 .. N - 1
      const perturbedFutureBars = deepFreeze(
        baseBars.map((b, idx) => {
          if (idx <= cutIdx) {
            return { ...b };
          }
          const scale = idx % 2 === 0 ? 5.25 : 0.18;
          return {
            ...b,
            open: b.open * scale,
            high: b.high * scale * 1.35,
            low: b.low * scale * 0.65,
            close: b.close * scale * 1.12,
            volume: b.volume * 14.0 + 250_000,
          };
        }),
      );

      const slicedDaily = computeDailyOhlcVarianceSeries(slicedBars);
      const pertDaily = computeDailyOhlcVarianceSeries(perturbedFutureBars);

      const slicedRolling = computeRollingWindowVolatilities(slicedBars, 20);
      const pertRolling = computeRollingWindowVolatilities(perturbedFutureBars, 20);

      const slicedHarSeries = evaluateCausalHarForecastSeries(slicedBars, harCfg);
      const singleHar = evaluateCausalHarForecast(slicedBars, harCfg);
      const pertHarSeries = evaluateCausalHarForecastSeries(perturbedFutureBars, harCfg);

      const singleCones = computeCausalVolatilityCones(slicedBars, coneOpts);
      const indexedCones = computeCausalVolatilityCones(perturbedFutureBars, {
        ...coneOpts,
        asOfIndex: cutIdx,
      });
      const pertConesSeries = computeCausalVolatilityConesSeries(perturbedFutureBars, coneOpts);

      const refDaily = fullDaily[cutIdx];
      const actDailySlice = slicedDaily[cutIdx];
      const actDailyPert = pertDaily[cutIdx];
      expect(refDaily).toBeDefined();
      expect(actDailySlice).toBeDefined();
      expect(actDailyPert).toBeDefined();
      if (refDaily !== undefined && actDailySlice !== undefined && actDailyPert !== undefined) {
        assertBitwiseDailyVariancePoint(actDailySlice, refDaily, `dailySlice@${String(cutIdx)}`);
        assertBitwiseDailyVariancePoint(actDailyPert, refDaily, `dailyPert@${String(cutIdx)}`);
      }

      const refRoll = fullRolling[cutIdx];
      const actRollSlice = slicedRolling[cutIdx];
      const actRollPert = pertRolling[cutIdx];
      expect(refRoll).toBeDefined();
      expect(actRollSlice).toBeDefined();
      expect(actRollPert).toBeDefined();
      if (refRoll !== undefined && actRollSlice !== undefined && actRollPert !== undefined) {
        assertBitwiseRollingVolPoint(actRollSlice, refRoll, `rollSlice@${String(cutIdx)}`);
        assertBitwiseRollingVolPoint(actRollPert, refRoll, `rollPert@${String(cutIdx)}`);
      }

      const refHar = fullHar[cutIdx];
      const actHarSlice = slicedHarSeries[cutIdx];
      const actHarPert = pertHarSeries[cutIdx];
      expect(refHar).toBeDefined();
      expect(actHarSlice).toBeDefined();
      expect(actHarPert).toBeDefined();
      if (refHar !== undefined && actHarSlice !== undefined && actHarPert !== undefined) {
        assertBitwiseHarForecast(actHarSlice, refHar, `harSlice@${String(cutIdx)}`);
        assertBitwiseHarForecast(singleHar, refHar, `harSingle@${String(cutIdx)}`);
        assertBitwiseHarForecast(actHarPert, refHar, `harPert@${String(cutIdx)}`);
      }

      const refCone = fullCones[cutIdx];
      const actConePert = pertConesSeries[cutIdx];
      expect(refCone).toBeDefined();
      expect(actConePert).toBeDefined();
      if (refCone !== undefined && actConePert !== undefined) {
        assertBitwiseConesSnapshot(singleCones, refCone, `coneSlice@${String(cutIdx)}`);
        assertBitwiseConesSnapshot(indexedCones, refCone, `coneIndexed@${String(cutIdx)}`);
        assertBitwiseConesSnapshot(actConePert, refCone, `conePert@${String(cutIdx)}`);
      }
    }
  });

  it('mantiene higiene estricta de código y DTOs (cero identificador prohibido, cero Date.now, NaN -> null)', () => {
    expect(toDtoNullable(Number.NaN)).toBeNull();
    expect(toDtoNullable(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toDtoNullable(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(Object.is(toDtoNullable(-0), 0)).toBe(true);

    const tsFiles = readdirSync(CORE_VOLATILITY_DIR).filter((f) => f.endsWith('.ts'));
    expect(tsFiles.sort()).toEqual([
      'conesAndVrp.ts',
      'estimators.ts',
      'harForecast.ts',
      'index.ts',
      'types.ts',
      'v22PromotedEngine.ts',
      'v22PromotedSnapshots.ts',
    ]);

    for (const fileName of tsFiles) {
      const content = readFileSync(path.join(CORE_VOLATILITY_DIR, fileName), 'utf8');
      expect(FORBIDDEN_ALIAS_RE.test(content), `${fileName} must not contain forbidden alias`).toBe(
        false,
      );
      expect(content.includes('Date.now'), `${fileName} must not call Date.now`).toBe(false);
      expect(content.includes('new Date'), `${fileName} must not call new Date`).toBe(false);
    }
  });
});
