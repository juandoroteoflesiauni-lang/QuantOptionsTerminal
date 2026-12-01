import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeCausalHorizonLabels,
  DIRECTIONAL_HORIZONS,
  evaluateSwingDirectionalSeries,
  evaluateSwingDirectionalSignal,
  SWING_DIRECTIONAL_GOVERNANCE,
  toCausalHorizonLabelDto,
  toSwingDirectionalSignalDto,
  type CausalHorizonLabelDto,
  type ComputeCausalHorizonLabelsOptions,
  type DirectionalBarInput,
  type DirectionalHorizon,
  type SwingDirectionalConfig,
  type SwingDirectionalSignal,
  type SwingDirectionalSignalDto,
} from '../src/core/directional/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures/directional_swing_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools/gen_directional_swing_fixture.py');
const CORE_DIR_PATH = path.resolve(REPO_ROOT, 'src/core/directional');
const TOLERANCE = 1e-9;
const JSON_FORBIDDEN_NUMERIC_RE = /\bNaN\b|\bInfinity\b|-Infinity/;
const FORBIDDEN_ALIAS_RE = new RegExp(['ka', 'ppa'].join(''), 'i');

interface FixtureSignalCase {
  readonly bars: readonly DirectionalBarInput[];
  readonly config: SwingDirectionalConfig;
  readonly expected: SwingDirectionalSignalDto;
}

interface FixtureLabelCase {
  readonly bars: readonly DirectionalBarInput[];
  readonly horizonBars: DirectionalHorizon;
  readonly options: ComputeCausalHorizonLabelsOptions;
  readonly expected: readonly CausalHorizonLabelDto[];
}

interface FixtureSeriesTruncationCase {
  readonly bars: readonly DirectionalBarInput[];
  readonly config: SwingDirectionalConfig;
  readonly truncationIndices: readonly number[];
  readonly expectedSeries: readonly SwingDirectionalSignalDto[];
}

interface DirectionalReferenceFixture {
  readonly schemaVersion: 'directional-swing-reference-v1';
  readonly generator: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly signalCases: Readonly<Record<string, FixtureSignalCase>>;
    readonly labelCases: Readonly<Record<string, FixtureLabelCase>>;
    readonly seriesTruncationCase: FixtureSeriesTruncationCase;
  };
}

interface ParityStats {
  maxAbsDiff: number;
  scalarComparisons: number;
}

const fixtureRawBytes = readFileSync(FIXTURE_PATH);
const fixture = JSON.parse(fixtureRawBytes.toString('utf8')) as DirectionalReferenceFixture;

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

function assertExactBitwiseSignalEquality(
  actual: SwingDirectionalSignal,
  expected: SwingDirectionalSignal,
  label: string,
): void {
  const numPairs: readonly [string, number, number][] = [
    ['asOfUtcSec', actual.asOfUtcSec, expected.asOfUtcSec],
    ['rawCompositeScore', actual.rawCompositeScore, expected.rawCompositeScore],
    ['probabilityUp', actual.probabilityUp, expected.probabilityUp],
    ['probabilityDown', actual.probabilityDown, expected.probabilityDown],
    ['expectedGrossEdgeBps', actual.expectedGrossEdgeBps, expected.expectedGrossEdgeBps],
    ['expectedNetEdgeBps', actual.expectedNetEdgeBps, expected.expectedNetEdgeBps],
    ['confidence01', actual.confidence01, expected.confidence01],
    ['applicableCoverage', actual.applicableCoverage, expected.applicableCoverage],
    ['manskiLower', actual.manskiEdgeBoundsBps[0], expected.manskiEdgeBoundsBps[0]],
    ['manskiUpper', actual.manskiEdgeBoundsBps[1], expected.manskiEdgeBoundsBps[1]],
    ['roundTripCostBps', actual.roundTripCostBps, expected.roundTripCostBps],
    ['volDailyEntry', actual.volDailyEntry, expected.volDailyEntry],
    ['trendMomentumZ', actual.components.trendMomentumZ, expected.components.trendMomentumZ],
    [
      'stretchReversionZ',
      actual.components.stretchReversionZ,
      expected.components.stretchReversionZ,
    ],
    [
      'relativeStrengthZ',
      actual.components.relativeStrengthZ,
      expected.components.relativeStrengthZ,
    ],
    [
      'volumeParticipationZ',
      actual.components.volumeParticipationZ,
      expected.components.volumeParticipationZ,
    ],
    [
      'bimonetaryBasisPenaltyZ',
      actual.components.bimonetaryBasisPenaltyZ,
      expected.components.bimonetaryBasisPenaltyZ,
    ],
  ];

  for (const [field, a, b] of numPairs) {
    expect(Number.isNaN(a), `${label}.${field} NaN mask`).toBe(Number.isNaN(b));
    expect(Object.is(a, b), `${label}.${field} bitwise Object.is(${String(a)}, ${String(b)})`).toBe(
      true,
    );
  }

  expect(actual.status, `${label}.status`).toBe(expected.status);
  expect(actual.side, `${label}.side`).toBe(expected.side);
  expect(actual.applicableComponentsCount, `${label}.applicableComponentsCount`).toBe(
    expected.applicableComponentsCount,
  );
  expect(actual.observedComponentsCount, `${label}.observedComponentsCount`).toBe(
    expected.observedComponentsCount,
  );
  expect(actual.reasonCodes, `${label}.reasonCodes`).toEqual(expected.reasonCodes);
  expect(actual.governance, `${label}.governance`).toEqual(SWING_DIRECTIONAL_GOVERNANCE);
}

describe('Pieza F3-1 — Motor Direccional Swing Causal (DR-3, 2–15 sesiones)', () => {
  it('regenera fixtures/directional_swing_reference.json de forma determinista byte-a-byte con python', () => {
    expect(fixture.schemaVersion).toBe('directional-swing-reference-v1');
    expect(fixture.tolerance).toBe(TOLERANCE);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qot-f31-'));
    const tmpOutPath = path.join(tmpDir, 'directional_swing_reference.json');
    try {
      execFileSync('python', [GENERATOR_PATH, '--out', tmpOutPath], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
        timeout: 15_000,
      });

      const regeneratedBytes = readFileSync(tmpOutPath);
      expect(Buffer.compare(fixtureRawBytes, regeneratedBytes)).toBe(0);

      const regeneratedText = regeneratedBytes.toString('utf8');
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(regeneratedText)).toBe(false);
      expect(FORBIDDEN_ALIAS_RE.test(regeneratedText)).toBe(false);

      const parsed = JSON.parse(regeneratedText) as DirectionalReferenceFixture;
      const shaCheck = createHash('sha256')
        .update(
          // Python sort_keys=True, separators=(',', ':')
          execFileSync(
            'python',
            [
              '-c',
              "import json, pathlib, sys; d=json.loads(pathlib.Path(sys.argv[1]).read_text('utf-8')); print(json.dumps(d['payload'], sort_keys=True, separators=(',', ':'), allow_nan=False), end='')",
              tmpOutPath,
            ],
            { cwd: REPO_ROOT, encoding: 'utf8' },
          ),
          'utf8',
        )
        .digest('hex');
      expect(parsed.payloadSha256).toBe(shaCheck);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('alcanza paridad <= 1e-9 contra el oráculo Python en los 16 escenarios de señal (US_FULL, ADR_DUAL, BYMA_LITE y bordes inválidos)', () => {
    const stats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };
    const caseEntries = Object.entries(fixture.payload.signalCases);
    expect(caseEntries.length).toBe(16);

    for (const [caseName, entry] of caseEntries) {
      const frozenBars = deepFreeze(structuredClone(entry.bars));
      const frozenConfig = deepFreeze(structuredClone(entry.config));

      const rawSignal = evaluateSwingDirectionalSignal(frozenBars, frozenConfig);
      expect(rawSignal.governance).toEqual({
        regimeTag: 'EXPERIMENT_ONLY',
        executionAuthorized: false,
        validationStage: 'UNVALIDATED_CORE',
      });

      const dto = toSwingDirectionalSignalDto(rawSignal);
      const serializedDto = JSON.stringify(dto);
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(serializedDto), `${caseName} JSON hygiene`).toBe(false);
      expect(FORBIDDEN_ALIAS_RE.test(serializedDto), `${caseName} alias hygiene`).toBe(false);

      compareDeepWithinTolerance(dto, entry.expected, `signalCases.${caseName}`, stats);
    }

    // Verificaciones semánticas explícitas sobre los regímenes clave del fixture
    for (const h of DIRECTIONAL_HORIZONS) {
      const upCase = fixture.payload.signalCases[`us_full_uptrend_h${String(h)}`];
      expect(upCase?.expected.status).toBe('VALID');
      expect(upCase?.expected.side).toBe(1);
    }

    const bearCase = fixture.payload.signalCases['us_full_bearish_stretch_h5'];
    expect(bearCase?.expected.status).toBe('VALID');
    expect(bearCase?.expected.side).toBe(-1);
    expect(bearCase?.expected.reasonCodes).toContain('STRETCH_CLIMAX_DAMPENING');

    const costGateCase = fixture.payload.signalCases['us_full_edge_below_cost_h2'];
    expect(costGateCase?.expected.side).toBe(0);
    expect(costGateCase?.expected.reasonCodes).toContain('EDGE_BELOW_ROUND_TRIP_COST');

    const manskiCase = fixture.payload.signalCases['us_full_missing_benchmark_manski_h10'];
    expect(manskiCase?.expected.status).toBe('DEGRADED');
    expect(manskiCase?.expected.applicableCoverage).toBe(0.75);
    const [mLo, mHi] = manskiCase?.expected.manskiEdgeBoundsBps ?? [null, null];
    const mNet = manskiCase?.expected.expectedNetEdgeBps ?? null;
    expect(mLo !== null && mHi !== null && mNet !== null && mLo < mNet && mNet < mHi).toBe(true);

    const adrNormal = fixture.payload.signalCases['adr_dual_normal_h5'];
    const adrOutlier = fixture.payload.signalCases['adr_dual_ccl_outlier_h5'];
    expect(adrNormal?.expected.status).toBe('VALID');
    expect(adrOutlier?.expected.status).toBe('DEGRADED');
    expect(adrOutlier?.expected.reasonCodes).toContain('CCL_TARGET_OUTLIER_PENALTY');
    expect(
      Math.abs(adrOutlier?.expected.rawCompositeScore ?? 999),
    ).toBeLessThan(Math.abs(adrNormal?.expected.rawCompositeScore ?? 0));

    const bymaEnabled = fixture.payload.signalCases['byma_lite_enabled_h5'];
    const bymaDegraded = fixture.payload.signalCases['byma_lite_degraded_30pct_zero_vol_h10'];
    const bymaBuffer = fixture.payload.signalCases['byma_lite_degraded_friction_buffer_h5'];
    const bymaAbstain = fixture.payload.signalCases['byma_lite_abstain_blocked_h5'];
    expect(bymaEnabled?.expected.status).toBe('VALID');
    expect(bymaDegraded?.expected.status).toBe('DEGRADED');
    expect(bymaDegraded?.expected.side).toBe(1);
    expect(bymaBuffer?.expected.status).toBe('DEGRADED');
    expect(bymaBuffer?.expected.side).toBe(0);
    expect(bymaBuffer?.expected.reasonCodes).toContain('DEGRADED_FRICTION_BUFFER_APPLIED');
    expect(bymaAbstain?.expected.status).toBe('ABSTAIN');
    expect(bymaAbstain?.expected.side).toBe(0);
    expect(bymaAbstain?.expected.probabilityUp).toBeNull();
    expect(bymaAbstain?.expected.expectedNetEdgeBps).toBeNull();
    expect(bymaAbstain?.expected.reasonCodes).toEqual(['ILLIQUID_BYMA_LITE_BLOCKED']);

    // Bordes inválidos producen NaN internamente y null en DTO (sin fallbacks a 0)
    for (const invalidKey of [
      'invalid_bars_lt_31',
      'invalid_price_le_zero',
      'invalid_negative_cost',
    ]) {
      const invEntry = fixture.payload.signalCases[invalidKey];
      expect(invEntry).toBeDefined();
      if (invEntry !== undefined) {
        const raw = evaluateSwingDirectionalSignal(invEntry.bars, invEntry.config);
        expect(raw.status).toBe('ABSTAIN');
        expect(raw.side).toBe(0);
        expect(Number.isNaN(raw.rawCompositeScore)).toBe(true);
        expect(Number.isNaN(raw.probabilityUp)).toBe(true);
        expect(Number.isNaN(raw.expectedNetEdgeBps)).toBe(true);
        expect(Number.isNaN(raw.manskiEdgeBoundsBps[0])).toBe(true);
        expect(Number.isNaN(raw.manskiEdgeBoundsBps[1])).toBe(true);
      }
    }

    expect(stats.scalarComparisons).toBeGreaterThan(150);
    expect(stats.maxAbsDiff).toBeLessThanOrEqual(TOLERANCE);
  });

  it('alcanza paridad <= 1e-9 en etiquetado causal CLOSE_TO_CLOSE, NEXT_OPEN y triple barrera con resolveIndex exacto', () => {
    const stats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };
    const labelEntries = Object.entries(fixture.payload.labelCases);
    expect(labelEntries.length).toBe(4);

    for (const [caseName, entry] of labelEntries) {
      const frozenBars = deepFreeze(structuredClone(entry.bars));
      const frozenOpts = deepFreeze(structuredClone(entry.options));

      const rawLabels = computeCausalHorizonLabels(frozenBars, entry.horizonBars, frozenOpts);
      const dtoLabels = rawLabels.map((lbl) => toCausalHorizonLabelDto(lbl));

      const serialized = JSON.stringify(dtoLabels);
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(serialized), `${caseName} JSON hygiene`).toBe(false);
      compareDeepWithinTolerance(dtoLabels, entry.expected, `labelCases.${caseName}`, stats);
    }

    // Verifica resolución temprana de triple barrera (< t + H) y NaN sin fallback en barra corrupta
    const h5Labels = computeCausalHorizonLabels(
      fixture.payload.labelCases['us_full_close_to_close_triple_barrier_h5']?.bars ?? [],
      5,
      fixture.payload.labelCases['us_full_close_to_close_triple_barrier_h5']?.options,
    );
    const earlyTouches = h5Labels.filter((l) => l.resolveIndex < l.entryIndex + 5);
    expect(earlyTouches.length).toBeGreaterThan(0);
    expect(h5Labels.some((l) => l.tripleBarrierOutcome === 1)).toBe(true);
    expect(h5Labels.some((l) => l.tripleBarrierOutcome === -1)).toBe(true);
    expect(h5Labels.some((l) => l.tripleBarrierOutcome === 0)).toBe(true);

    // Warmup t < 20 tiene realizedVolEntry = NaN y volScaledReturn = NaN
    expect(Number.isNaN(h5Labels[0]?.realizedVolEntry ?? 0)).toBe(true);
    expect(Number.isNaN(h5Labels[0]?.volScaledReturn ?? 0)).toBe(true);

    const corruptLabels = computeCausalHorizonLabels(
      fixture.payload.labelCases['invalid_corrupt_bar_in_label_path_h5']?.bars ?? [],
      5,
      fixture.payload.labelCases['invalid_corrupt_bar_in_label_path_h5']?.options,
    );
    const affectedAt27 = corruptLabels[27];
    expect(affectedAt27).toBeDefined();
    if (affectedAt27 !== undefined) {
      expect(Number.isNaN(affectedAt27.grossLogReturn)).toBe(true);
      expect(Number.isNaN(affectedAt27.grossSimpleReturnBps)).toBe(true);
      expect(Number.isNaN(affectedAt27.netReturnAfterCostBps)).toBe(true);
      expect(Number.isNaN(affectedAt27.volScaledReturn)).toBe(true);
    }

    expect(stats.scalarComparisons).toBeGreaterThan(500);
    expect(stats.maxAbsDiff).toBeLessThanOrEqual(TOLERANCE);
  });

  it('verifica invariante estricto de truncamiento causal bit-a-bit y ausencia de fuga futura ante perturbaciones en bars[t+1..]', () => {
    const truncCase = fixture.payload.seriesTruncationCase;
    const fullBars = deepFreeze(structuredClone(truncCase.bars));
    const cfg = deepFreeze(structuredClone(truncCase.config));

    const fullSeries = evaluateSwingDirectionalSeries(fullBars, cfg);
    const fullSeriesDtos = fullSeries.map((s) => toSwingDirectionalSignalDto(s));

    const stats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };
    compareDeepWithinTolerance(
      fullSeriesDtos,
      truncCase.expectedSeries,
      'seriesTruncationCase.expectedSeries',
      stats,
    );

    for (const cutIdx of truncCase.truncationIndices) {
      const refAtCut = fullSeries[cutIdx];
      expect(refAtCut).toBeDefined();
      if (refAtCut === undefined) {
        continue;
      }

      const prefixBars = fullBars.slice(0, cutIdx + 1);
      const prefixSeries = evaluateSwingDirectionalSeries(prefixBars, cfg);
      const truncAtCut = prefixSeries[cutIdx];
      expect(truncAtCut).toBeDefined();
      if (truncAtCut !== undefined) {
        assertExactBitwiseSignalEquality(refAtCut, truncAtCut, `truncation[t=${String(cutIdx)}]`);
      }

      const singleAtCut = evaluateSwingDirectionalSignal(prefixBars, cfg);
      assertExactBitwiseSignalEquality(refAtCut, singleAtCut, `single[t=${String(cutIdx)}]`);

      // Perturbación extrema e incluso corrupta en t + 1 .. N-1 no altera un solo bit en 0..t
      if (cutIdx + 1 < fullBars.length) {
        const perturbedBars: DirectionalBarInput[] = fullBars.map((bar, idx) => {
          if (idx <= cutIdx) {
            return bar;
          }
          return {
            ...bar,
            open: idx === cutIdx + 1 ? -50 : bar.open * 12,
            high: idx === cutIdx + 1 ? -10 : bar.high * 15,
            low: idx === cutIdx + 1 ? -90 : bar.low * 8,
            close: idx === cutIdx + 1 ? 0 : bar.close * 14,
            volume: bar.volume * 100,
          };
        });
        const perturbedSeries = evaluateSwingDirectionalSeries(perturbedBars, cfg);
        for (let k = 0; k <= cutIdx; k += 1) {
          const refK = fullSeries[k];
          const pertK = perturbedSeries[k];
          expect(refK !== undefined && pertK !== undefined).toBe(true);
          if (refK !== undefined && pertK !== undefined) {
            assertExactBitwiseSignalEquality(
              refK,
              pertK,
              `perturbed[cut=${String(cutIdx)}, k=${String(k)}]`,
            );
          }
        }
      }
    }
  });

  it('garantiza higiene estricta de gobernanza, rechazo de milisegundos y ausencia total del alias prohibido en código y DTOs', () => {
    const coreFiles = readdirSync(CORE_DIR_PATH).filter((f) => f.endsWith('.ts'));
    expect(coreFiles.sort()).toEqual(['index.ts', 'labels.ts', 'signals.ts', 'types.ts']);
    for (const fileName of coreFiles) {
      const srcText = readFileSync(path.resolve(CORE_DIR_PATH, fileName), 'utf8');
      expect(FORBIDDEN_ALIAS_RE.test(srcText), `${fileName} must not contain forbidden alias`).toBe(
        false,
      );
      expect(srcText.includes('Date.now'), `${fileName} must not call Date.now`).toBe(false);
      expect(srcText.includes('Math.random'), `${fileName} must not call Math.random`).toBe(false);
    }

    // Rechazo explícito de timestamps en milisegundos (AGENTS.md regla 2)
    const msBars: DirectionalBarInput[] = fixture.payload.seriesTruncationCase.bars.map((b) => ({
      ...b,
      timestampUtcSec: b.timestampUtcSec * 1_000,
    }));
    const msSignal = evaluateSwingDirectionalSignal(
      msBars,
      fixture.payload.seriesTruncationCase.config,
    );
    expect(msSignal.status).toBe('ABSTAIN');
    expect(msSignal.reasonCodes).toContain('NON_MONOTONIC_TIMESTAMPS');
    expect(() => computeCausalHorizonLabels(msBars, 5)).toThrow(RangeError);
  });
});
