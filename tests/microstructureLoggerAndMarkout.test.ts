/**
 * Suite dedicada Pieza F2-3 — Event-Triggered Microstructure Logger,
 * Contrafactuales de Ejecución, Markouts y Secuencias Anytime-Valid (Shadow Mode DR-8).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExecutionMarkout,
  computeAnytimeValidNormalMixRadius,
  computeDeltaIsImprovementBps,
  computeDeterministicEventId,
  computeImplementationShortfallTotalBps,
  computeL1OfiStep,
  computeMarkoutExecBps,
  computeMarkoutInfoBps,
  computePairedPolicyDeltaIsBps,
  computePriceAlignedMlofi,
  evaluateAnytimeValidImprovement,
  evaluatePolicyVsControls,
  isEligibleExAnteZoneTouch,
  MARKOUT_HORIZONS,
  toAnytimeValidEvaluationDto,
  type ExecutionMarkout,
  type ExecutionPolicy,
  type HorizonFutureQuotes,
  type IntendedSide,
  type MarketDataEventEnvelope,
  type MarkoutHorizon,
  type ProviderId,
  type TriggerClass,
  type UniverseId,
} from '../src/core/microstructure/index.js';
import {
  EventTriggeredMicrostructureLogger,
  readEpisodesFromDisk,
  readMarkoutsFromDisk,
  replayRawFramesFromDisk,
  resolveMicrostructureLoggerStorageDir,
  type LoggerFsOps,
} from '../src/server/microstructure/eventTriggeredLogger.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'fixtures', 'microstructure_logger_reference.json');
const GENERATOR_PATH = resolve(REPO_ROOT, 'tools', 'gen_microstructure_logger_fixture.py');
const TOLERANCE = 1e-9;
const JSON_FORBIDDEN_TOKEN = /(?<=[:,[])\s*(?:NaN|-?Infinity|undefined)(?=\s*[,\]}])/;

interface FixtureEventIdCase {
  readonly caseId: string;
  readonly input: {
    readonly universe: UniverseId;
    readonly symbol: string;
    readonly providerId: ProviderId;
    readonly triggerClass: TriggerClass;
    readonly triggerUtcMs: number;
    readonly zoneId: string | null;
  };
  readonly expectedEventId: string;
}

interface FixturePolicyOutcome {
  readonly executed: boolean;
  readonly fillPrice: number | null;
  readonly markoutInfoBps: Readonly<Record<MarkoutHorizon, number | null>>;
  readonly markoutExecBps: Readonly<Record<MarkoutHorizon, number | null>>;
  readonly implementationShortfallTotalBps: number | null;
  readonly deltaIsVsBaselineBps: number | null;
}

interface FixtureMarkoutScenario {
  readonly scenarioId: string;
  readonly intendedSide: IntendedSide;
  readonly arrivalMidPrice: number;
  readonly refTerminalPrice: number;
  readonly feeBps: number;
  readonly horizons: Readonly<Record<MarkoutHorizon, HorizonFutureQuotes>>;
  readonly expectedByPolicy: Readonly<Record<ExecutionPolicy, FixturePolicyOutcome>>;
}

interface FixtureAnytimeCase {
  readonly caseId: string;
  readonly universe?: string;
  readonly nEff: number;
  readonly sigmaBps: number;
  readonly alpha: number;
  readonly nTarget: number;
  readonly rho?: number;
  readonly expectedRadiusBps: number | null;
}

interface MicrostructureLoggerFixture {
  readonly meta: {
    readonly schemaVersion: number;
    readonly piece: string;
    readonly oracle: string;
    readonly tolerance: number;
    readonly bodySha256: string;
  };
  readonly eventIdCases: readonly FixtureEventIdCase[];
  readonly markoutScenarios: readonly FixtureMarkoutScenario[];
  readonly anytimeValid: {
    readonly validCases: readonly FixtureAnytimeCase[];
    readonly invalidCases: readonly FixtureAnytimeCase[];
  };
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as MicrostructureLoggerFixture;
const tempDirsToClean: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirsToClean.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function expectClose(actual: number, expected: number, tol = TOLERANCE): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
}

describe('F2-3 · Paridad <= 1e-9 contra Oráculo Python (eventId, Markouts, IS_total y Anytime-Valid)', () => {
  it('reproduce exactamente los hashes SHA-256 (16 hex chars) deterministas de eventId', () => {
    for (const item of fixture.eventIdCases) {
      const actual = computeDeterministicEventId(item.input);
      expect(actual).toBe(item.expectedEventId);
      expect(actual).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(() =>
      computeDeterministicEventId({
        universe: 'US_FULL',
        symbol: 'AAPL',
        providerId: 'TRADIER_WS',
        triggerClass: 'ZONE_TOUCH_CONFIRMED',
        triggerUtcMs: Number.NaN,
        zoneId: 'Z1',
      }),
    ).toThrow(RangeError);
  });

  it('verifica markoutInfoBps, markoutExecBps, IS_total y Delta IS en las 4 políticas (+1/-1 y missed-trade)', () => {
    const policies: readonly ExecutionPolicy[] = [
      'BASELINE_TOUCH',
      'TIME_MATCHED_CONTROL',
      'MICRO_CONFIRMED',
      'ABSTENTION',
    ];

    for (const sc of fixture.markoutScenarios) {
      const baseExpected = sc.expectedByPolicy.BASELINE_TOUCH;
      const baseIs = computeImplementationShortfallTotalBps({
        intendedSide: sc.intendedSide,
        executed: baseExpected.executed,
        arrivalMidPrice: sc.arrivalMidPrice,
        fillPrice: baseExpected.fillPrice,
        refTerminalPrice: sc.refTerminalPrice,
        feeBps: sc.feeBps,
      });

      for (const policy of policies) {
        const exp = sc.expectedByPolicy[policy];
        const built = buildExecutionMarkout({
          eventId: `evt_${sc.scenarioId}`,
          policy,
          executionMode: 'PAPER_SIMULATED',
          intendedSide: sc.intendedSide,
          executed: exp.executed,
          decisionUtcMs: 1_732_028_400_000,
          fillUtcMs: exp.executed ? 1_732_028_402_500 : null,
          arrivalMidPrice: sc.arrivalMidPrice,
          fillPrice: exp.fillPrice,
          feeBps: sc.feeBps,
          refTerminalPrice: sc.refTerminalPrice,
          horizonQuotes: sc.horizons,
        });

        // Gobernanza Nivel 3 obligatoria
        expect(built.regimeTag).toBe('EXPERIMENT_ONLY');
        expect(built.executionAuthorized).toBe(false);

        for (const h of MARKOUT_HORIZONS) {
          const hq = sc.horizons[h];
          const infoRaw = computeMarkoutInfoBps(
            sc.intendedSide,
            sc.arrivalMidPrice,
            hq.midFuture,
            exp.executed,
          );
          const execRaw = computeMarkoutExecBps({
            intendedSide: sc.intendedSide,
            executed: exp.executed,
            arrivalMidPrice: sc.arrivalMidPrice,
            fillPrice: exp.fillPrice ?? Number.NaN,
            exitBidFuture: hq.exitBidFuture,
            exitAskFuture: hq.exitAskFuture,
            feeBps: sc.feeBps,
          });

          const expInfo = exp.markoutInfoBps[h];
          const expExec = exp.markoutExecBps[h];
          if (expInfo === null) {
            expect(Number.isNaN(infoRaw)).toBe(true);
            expect(built.markoutInfoBps[h]).toBeNull();
          } else {
            expectClose(infoRaw, expInfo);
            expectClose(built.markoutInfoBps[h] ?? Number.NaN, expInfo);
          }

          if (expExec === null) {
            expect(Number.isNaN(execRaw)).toBe(true);
            expect(built.markoutExecBps[h]).toBeNull();
          } else {
            expectClose(execRaw, expExec);
            expectClose(built.markoutExecBps[h] ?? Number.NaN, expExec);
          }
        }

        const isRaw = computeImplementationShortfallTotalBps({
          intendedSide: sc.intendedSide,
          executed: exp.executed,
          arrivalMidPrice: sc.arrivalMidPrice,
          fillPrice: exp.fillPrice,
          refTerminalPrice: sc.refTerminalPrice,
          feeBps: sc.feeBps,
        });
        if (exp.implementationShortfallTotalBps === null) {
          expect(Number.isNaN(isRaw)).toBe(true);
          expect(built.implementationShortfallTotalBps).toBeNull();
        } else {
          expectClose(isRaw, exp.implementationShortfallTotalBps);
          expectClose(
            built.implementationShortfallTotalBps ?? Number.NaN,
            exp.implementationShortfallTotalBps,
          );
        }

        const deltaRaw = computeDeltaIsImprovementBps(isRaw, baseIs);
        if (exp.deltaIsVsBaselineBps !== null) {
          expectClose(deltaRaw, exp.deltaIsVsBaselineBps);
        }
      }

      // Verifica explícitamente signo de missed-trade (evitar pérdida vs perder rally)
      if (sc.scenarioId === 'buy_adverse_move_avoided_by_abstention') {
        expect(sc.expectedByPolicy.ABSTENTION.deltaIsVsBaselineBps).toBeGreaterThan(100);
      }
      if (sc.scenarioId === 'buy_favorable_rally_missed_trade_penalty') {
        expect(sc.expectedByPolicy.ABSTENTION.deltaIsVsBaselineBps).toBeLessThan(-100);
      }
    }

    // Lado neutral 0 o entradas inválidas -> NaN
    expect(Number.isNaN(computeMarkoutInfoBps(0, 100, 101, true))).toBe(true);
    expect(
      Number.isNaN(
        computeImplementationShortfallTotalBps({
          intendedSide: 0,
          executed: true,
          arrivalMidPrice: 100,
          fillPrice: 100,
          refTerminalPrice: 101,
          feeBps: 1,
        }),
      ),
    ).toBe(true);
    expect(
      Number.isNaN(
        computeMarkoutExecBps({
          intendedSide: 1,
          executed: true,
          arrivalMidPrice: 100,
          fillPrice: 100,
          exitBidFuture: 101,
          exitAskFuture: 102,
          feeBps: -1,
        }),
      ),
    ).toBe(true);
  });

  it('verifica anytime_valid_normal_mix_radius (Howard et al. 2021) <= 1e-9 y bordes inválidos', () => {
    for (const c of fixture.anytimeValid.validCases) {
      const radius = computeAnytimeValidNormalMixRadius(c.nEff, c.sigmaBps, c.alpha, c.nTarget);
      expectClose(radius, c.expectedRadiusBps ?? Number.NaN);

      const evalSupported = evaluateAnytimeValidImprovement({
        nEff: c.nEff,
        meanDeltaIsBps: radius + 2.0,
        sigmaBps: c.sigmaBps,
        alpha: c.alpha,
        nTarget: c.nTarget,
        mdeTargetBps: 1.0,
      });
      expect(evalSupported.statisticallySupported).toBe(true);
      expect(evalSupported.status).toBe('VALID');
      expect(evalSupported.regimeTag).toBe('EXPERIMENT_ONLY');
      expect(evalSupported.executionAuthorized).toBe(false);
      expectClose(evalSupported.ciLowerBps, 2.0);

      const evalNotSupported = evaluateAnytimeValidImprovement({
        nEff: c.nEff,
        meanDeltaIsBps: radius + 0.5,
        sigmaBps: c.sigmaBps,
        alpha: c.alpha,
        nTarget: c.nTarget,
        mdeTargetBps: 1.0,
      });
      expect(evalNotSupported.statisticallySupported).toBe(false);
      expect(evalNotSupported.reasonCodes).toContain('MDE_NOT_EXCEEDED');
    }

    for (const c of fixture.anytimeValid.invalidCases) {
      const radius = computeAnytimeValidNormalMixRadius(c.nEff, c.sigmaBps, c.alpha, c.nTarget);
      expect(Number.isNaN(radius)).toBe(true);

      const evaluated = evaluateAnytimeValidImprovement({
        nEff: c.nEff,
        meanDeltaIsBps: 5.0,
        sigmaBps: c.sigmaBps,
        alpha: c.alpha,
        nTarget: c.nTarget,
        mdeTargetBps: 1.0,
      });
      expect(evaluated.statisticallySupported).toBe(false);
      expect(Number.isNaN(evaluated.radiusBps)).toBe(true);
      const dto = toAnytimeValidEvaluationDto(evaluated);
      expect(dto.radiusBps).toBeNull();
      expect(dto.ciLowerBps).toBeNull();
      expect(dto.ciUpperBps).toBeNull();
      expect(dto.regimeTag).toBe('EXPERIMENT_ONLY');
      expect(dto.executionAuthorized).toBe(false);
      expect(JSON.stringify(dto)).not.toMatch(JSON_FORBIDDEN_TOKEN);
    }
  });
});

describe('F2-3 · Guarda Causal Ex-Ante y Separación Estricta PAPER_SIMULATED vs. LIVE_BROKER_FILL', () => {
  it('rechaza cualquier toque de zona sin antelación estricta > 300_000 ms (5 min)', () => {
    const t0 = 1_732_028_400_000;

    // Exactamente 300_000 ms NO satisface zoneCreatedAtUtcMs < triggerUtcMs - 300_000
    const atBoundary = isEligibleExAnteZoneTouch(
      'ZONE_TOUCH_CONFIRMED',
      'ZONE_A',
      t0 - 300_000,
      t0,
    );
    expect(atBoundary.eligible).toBe(false);
    expect(atBoundary.reason).toBe('ZONE_LEAD_TIME_TOO_SHORT');

    const tooLate = isEligibleExAnteZoneTouch(
      'ZONE_TOUCH_UNCONFIRMED',
      'ZONE_A',
      t0 - 120_000,
      t0,
    );
    expect(tooLate.eligible).toBe(false);
    expect(tooLate.reason).toBe('ZONE_LEAD_TIME_TOO_SHORT');

    const missingZone = isEligibleExAnteZoneTouch(
      'ZONE_TOUCH_CONFIRMED',
      null,
      t0 - 600_000,
      t0,
    );
    expect(missingZone.eligible).toBe(false);
    expect(missingZone.reason).toBe('MISSING_ZONE_ID');

    // Estrictamente > 300_000 ms (300_001 ms) pasa
    const validTouch = isEligibleExAnteZoneTouch(
      'ZONE_TOUCH_CONFIRMED',
      'ZONE_A',
      t0 - 300_001,
      t0,
    );
    expect(validTouch.eligible).toBe(true);
    expect(validTouch.reason).toBe('OK');

    // Clases no-zona pasan sin zoneId
    for (const cls of [
      'OUT_OF_ZONE_CONTROL',
      'REGIME_STRATIFIED_SAMPLE',
      'FEED_ANOMALY_EVENT',
    ] as const) {
      const nonZone = isEligibleExAnteZoneTouch(cls, null, null, t0);
      expect(nonZone.eligible).toBe(true);
    }
  });

  it('rechaza mezclar PAPER_SIMULATED con LIVE_BROKER_FILL y exige superar TIME_MATCHED_CONTROL', () => {
    const makeMarkout = (
      eventId: string,
      policy: ExecutionPolicy,
      mode: 'PAPER_SIMULATED' | 'LIVE_BROKER_FILL',
      isTotalBps: number,
    ): ExecutionMarkout => ({
      eventId,
      policy,
      executionMode: mode,
      executed: policy !== 'ABSTENTION',
      decisionUtcMs: 1_732_028_400_000,
      fillUtcMs: policy !== 'ABSTENTION' ? 1_732_028_401_000 : null,
      waitTimeMs: policy !== 'ABSTENTION' ? 1_000 : null,
      arrivalMidPrice: 100,
      fillPrice: policy !== 'ABSTENTION' ? 100.01 : null,
      feeBps: 1,
      markoutInfoBps: { '1m': null, '5m': null, '30m': null, EOD: null, '2d': null },
      markoutExecBps: { '1m': null, '5m': null, '30m': null, EOD: null, '2d': null },
      implementationShortfallTotalBps: isTotalBps,
      regimeTag: 'EXPERIMENT_ONLY',
      executionAuthorized: false,
    });

    // 1) Par mixto PAPER + LIVE rechazado en computePairedPolicyDeltaIsBps
    const mixedPair = computePairedPolicyDeltaIsBps(
      makeMarkout('e1', 'MICRO_CONFIRMED', 'LIVE_BROKER_FILL', 10),
      makeMarkout('e1', 'BASELINE_TOUCH', 'PAPER_SIMULATED', 2),
    );
    expect(mixedPair.valid).toBe(false);
    expect(mixedPair.reasonCode).toBe('MIXED_EXECUTION_MODES');
    expect(Number.isNaN(mixedPair.deltaIsBps)).toBe(true);

    // 2) Evaluación agregada con modos mezclados rechazada
    const mixedAgg = evaluateAnytimeValidImprovement({
      nEff: 300,
      meanDeltaIsBps: 8,
      sigmaBps: 10,
      executionModes: ['PAPER_SIMULATED', 'LIVE_BROKER_FILL'],
    });
    expect(mixedAgg.status).toBe('INVALID');
    expect(mixedAgg.reasonCodes).toContain('MIXED_EXECUTION_MODES');
    expect(mixedAgg.statisticallySupported).toBe(false);

    // 3) Política que supera BASELINE_TOUCH y TIME_MATCHED_CONTROL (homogéneo PAPER_SIMULATED)
    const winningMarkouts: ExecutionMarkout[] = [];
    for (let i = 0; i < 60; i += 1) {
      const eid = `win_${String(i)}`;
      const jitter = (i % 5) - 2; // varianza controlada no nula
      winningMarkouts.push(makeMarkout(eid, 'BASELINE_TOUCH', 'PAPER_SIMULATED', 0));
      winningMarkouts.push(makeMarkout(eid, 'TIME_MATCHED_CONTROL', 'PAPER_SIMULATED', 2 + 0.2 * jitter));
      winningMarkouts.push(makeMarkout(eid, 'MICRO_CONFIRMED', 'PAPER_SIMULATED', 12 + jitter));
    }
    const winEval = evaluatePolicyVsControls({
      candidatePolicy: 'MICRO_CONFIRMED',
      markouts: winningMarkouts,
      mdeTargetBps: 3.0,
    });
    expect(winEval.status).toBe('VALID');
    expect(winEval.executionMode).toBe('PAPER_SIMULATED');
    expect(winEval.statisticallySupported).toBe(true);
    expect(winEval.regimeTag).toBe('EXPERIMENT_ONLY');
    expect(winEval.executionAuthorized).toBe(false);

    // 4) Política que supera BASELINE_TOUCH pero NO supera TIME_MATCHED_CONTROL -> NO soportada
    const controlTiedMarkouts: ExecutionMarkout[] = [];
    for (let i = 0; i < 60; i += 1) {
      const eid = `tie_${String(i)}`;
      const jitter = (i % 5) - 2;
      controlTiedMarkouts.push(makeMarkout(eid, 'BASELINE_TOUCH', 'PAPER_SIMULATED', 0));
      controlTiedMarkouts.push(makeMarkout(eid, 'TIME_MATCHED_CONTROL', 'PAPER_SIMULATED', 12 + 0.5 * jitter));
      controlTiedMarkouts.push(makeMarkout(eid, 'MICRO_CONFIRMED', 'PAPER_SIMULATED', 12 + jitter));
    }
    const tieEval = evaluatePolicyVsControls({
      candidatePolicy: 'MICRO_CONFIRMED',
      markouts: controlTiedMarkouts,
      mdeTargetBps: 3.0,
    });
    expect(tieEval.vsBaseline.statisticallySupported).toBe(true);
    expect(tieEval.vsTimeMatchedControl.statisticallySupported).toBe(false);
    expect(tieEval.statisticallySupported).toBe(false);
    expect(tieEval.reasonCodes).toContain('CONTROL_NOT_BEATEN');

    // 5) Mezcla PAPER + LIVE en evaluatePolicyVsControls -> INVALID
    const mixedEval = evaluatePolicyVsControls({
      candidatePolicy: 'MICRO_CONFIRMED',
      markouts: [
        ...winningMarkouts.slice(0, 6),
        makeMarkout('mix_live', 'MICRO_CONFIRMED', 'LIVE_BROKER_FILL', 15),
      ],
    });
    expect(mixedEval.status).toBe('INVALID');
    expect(mixedEval.reasonCodes).toContain('MIXED_EXECUTION_MODES');
    expect(mixedEval.statisticallySupported).toBe(false);
  });
});

describe('F2-3 · Event-Triggered Logger Real en os.tmpdir(), Deduplicación, I/O Isolation y Replay Bit-a-Bit', () => {
  it('aísla automáticamente en memoria bajo VITEST=true cuando storageDir se omite', () => {
    expect(resolveMicrostructureLoggerStorageDir(undefined, { VITEST: 'true' })).toBeNull();
    expect(resolveMicrostructureLoggerStorageDir(null, {})).toBeNull();
    const defaultLogger = new EventTriggeredMicrostructureLogger();
    expect(defaultLogger.getStorageDir()).toBeNull();
  });

  it('evicta el ring buffer de 120s, deduplica ventanas solapadas (touchOrdinal 1->2, 0 duplicados en .jsonl.gz), captura 5 clases y aísla errores I/O', async () => {
    const dir = await createTempDir('qot-f2-3-logger-');
    const logger = new EventTriggeredMicrostructureLogger({ storageDir: dir });

    // Fecha UTC fija: 2025-11-20T15:00:00.000Z
    const t0 = Date.UTC(2025, 10, 20, 15, 0, 0);

    const makeUsEnvelope = (rxMs: number, bidPx: number, bidSz: number, askPx: number, askSz: number, seq: number): MarketDataEventEnvelope => ({
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: rxMs - 20,
      receiveTimeUtcMs: rxMs,
      sessionPhase: 'CONTINUOUS',
      providerSeq: seq,
      sizeUnit: 'SHARES',
      bestBid: bidPx,
      bestBidSize: bidSz,
      bestAsk: askPx,
      bestAskSize: askSz,
    });

    // 1) Frames antiguos fuera de la ventana de 120s (-150s, -130s) deben evictarse
    logger.recordFrame(makeUsEnvelope(t0 - 150_000, 100.0, 100, 100.02, 100, 1), 'HEALTHY');
    logger.recordFrame(makeUsEnvelope(t0 - 130_000, 100.0, 110, 100.02, 100, 2), 'HEALTHY');
    // Frames dentro de [t0 - 120s, t0]
    logger.recordFrame(makeUsEnvelope(t0 - 120_000, 100.0, 200, 100.02, 200, 3), 'HEALTHY');
    logger.recordFrame(makeUsEnvelope(t0 - 60_000, 100.0, 300, 100.02, 200, 4), 'HEALTHY');
    logger.recordFrame(makeUsEnvelope(t0, 100.0, 400, 100.02, 200, 5), 'HEALTHY');

    const bufferedBeforeTrigger = logger.getBufferedFrames('TRADIER_WS', 'AAPL');
    expect(bufferedBeforeTrigger.map((f) => f.receiveTimeUtcMs)).toEqual([
      t0 - 120_000,
      t0 - 60_000,
      t0,
    ]);

    // Guarda causal ex-ante en logger: zona creada solo 60s antes -> rechazada sin escribir nada
    const rejectedTrigger = logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'ZONE_TOUCH_CONFIRMED',
      intendedSide: 1,
      zoneId: 'AVWAP_1',
      zoneCreatedAtUtcMs: t0 - 60_000,
      triggerUtcMs: t0,
      feedStateAtTrigger: 'HEALTHY',
    });
    expect(rejectedTrigger.accepted).toBe(false);
    expect(rejectedTrigger.rejectionReason).toBe('ZONE_LEAD_TIME_TOO_SHORT');
    expect(logger.getDiagnostics().persistedFrameCount).toBe(0);

    // 2) Primer toque válido (zona creada 10 min antes -> > 5 min) -> touchOrdinal = 1
    const touch1 = logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'ZONE_TOUCH_CONFIRMED',
      intendedSide: 1,
      zoneId: 'AVWAP_1',
      zoneCreatedAtUtcMs: t0 - 600_000,
      triggerUtcMs: t0,
      feedStateAtTrigger: 'HEALTHY',
      refMidPrice: 100.01,
      refSpreadBps: 1.9998,
      unclassifiedVolumeShare: Number.NaN, // sanitizado a null en JSONL
      metricsSnapshot: { us_l1_ofi_tradier: 100, invalid_metric: Number.NaN },
    });
    expect(touch1.accepted).toBe(true);
    expect(touch1.persistedPrefixFrameCount).toBe(3);
    expect(touch1.extendedExistingEpisode).toBe(false);
    expect(touch1.event?.touchOrdinal).toBe(1);
    expect(touch1.event?.parentEpisodeId).toBe(touch1.event?.eventId);
    expect(touch1.event?.regimeTag).toBe('EXPERIMENT_ONLY');
    expect(touch1.event?.executionAuthorized).toBe(false);
    expect(touch1.event?.unclassifiedVolumeShare).toBeNull();
    expect(touch1.event?.metricsSnapshot['invalid_metric']).toBeNull();

    // Frames intermedios entre toque 1 y toque 2 (+30s, +90s)
    logger.recordFrame(makeUsEnvelope(t0 + 30_000, 100.01, 500, 100.02, 200, 6), 'HEALTHY');
    logger.recordFrame(makeUsEnvelope(t0 + 90_000, 100.01, 550, 100.02, 200, 7), 'HEALTHY');

    // 3) Re-toque solapado en la misma zona a t0 + 100s -> extiende horizonte a t0 + 400s, 0 frames duplicados
    const touch2 = logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'ZONE_TOUCH_UNCONFIRMED',
      intendedSide: 1,
      zoneId: 'AVWAP_1',
      zoneCreatedAtUtcMs: t0 - 600_000,
      triggerUtcMs: t0 + 100_000,
      feedStateAtTrigger: 'HEALTHY',
      refMidPrice: 100.015,
    });
    expect(touch2.accepted).toBe(true);
    expect(touch2.extendedExistingEpisode).toBe(true);
    expect(touch2.persistedPrefixFrameCount).toBe(0); // todos los frames previos ya fueron persistidos!
    expect(touch2.event?.touchOrdinal).toBe(2);
    expect(touch2.event?.parentEpisodeId).toBe(touch1.event?.eventId);

    // Frame dentro de la ventana extendida (+350s <= +400s) -> persistido
    logger.recordFrame(makeUsEnvelope(t0 + 350_000, 100.02, 600, 100.03, 200, 8), 'HEALTHY');
    // Frame fuera de la ventana extendida (+405s > +400s) -> NO persistido por touch2 (queda en ring buffer)
    logger.recordFrame(makeUsEnvelope(t0 + 405_000, 100.03, 600, 100.04, 200, 9), 'HEALTHY');
    expect(logger.getDiagnostics().persistedFrameCount).toBe(6);

    // 4) Captura de las 3 clases estratificadas restantes (incluyendo FEED_ANOMALY_EVENT en DEGRADED)
    // outOfZone en t0+500s incluye [t0+380s, t0+500s], capturando t0+405s sin duplicar los anteriores
    const outOfZone = logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'OUT_OF_ZONE_CONTROL',
      intendedSide: 0,
      zoneId: null,
      zoneCreatedAtUtcMs: null,
      triggerUtcMs: t0 + 500_000,
      feedStateAtTrigger: 'HEALTHY',
    });
    expect(outOfZone.persistedPrefixFrameCount).toBe(1);
    const regimeSample = logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'REGIME_STRATIFIED_SAMPLE',
      intendedSide: 0,
      zoneId: null,
      zoneCreatedAtUtcMs: null,
      triggerUtcMs: t0 + 510_000,
      feedStateAtTrigger: 'HEALTHY',
    });
    expect(regimeSample.persistedPrefixFrameCount).toBe(0);
    const anomalyEvent = logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'FEED_ANOMALY_EVENT',
      intendedSide: 0,
      zoneId: null,
      zoneCreatedAtUtcMs: null,
      triggerUtcMs: t0 + 520_000,
      feedStateAtTrigger: 'DEGRADED',
    });
    expect(anomalyEvent.persistedPrefixFrameCount).toBe(0);
    expect(outOfZone.accepted).toBe(true);
    expect(regimeSample.accepted).toBe(true);
    expect(anomalyEvent.accepted).toBe(true);
    expect(anomalyEvent.event?.feedStateAtTrigger).toBe('DEGRADED');

    // 5) Persistencia de markout contrafactual
    const markout = buildExecutionMarkout({
      eventId: touch1.event?.eventId ?? 'missing',
      policy: 'BASELINE_TOUCH',
      executionMode: 'PAPER_SIMULATED',
      intendedSide: 1,
      executed: true,
      decisionUtcMs: t0,
      fillUtcMs: t0 + 250,
      arrivalMidPrice: 100.01,
      fillPrice: 100.02,
      feeBps: 1.5,
      refTerminalPrice: 100.5,
    });
    logger.recordMarkout(markout);

    await logger.flush();

    // Verifica archivo raw .jsonl.gz directamente en disco (conteo literal de líneas === frames únicos)
    const gzPath = join(dir, 'raw_events', 'dt=2025-11-20', 'universe=US_FULL', 'frames.jsonl.gz');
    const rawGzBytes = await readFile(gzPath);
    const rawDecompressed = gunzipSync(rawGzBytes).toString('utf8');
    expect(rawDecompressed).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const rawLines = rawDecompressed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    // Exactamente 7 frames únicos (6 de touch1+touch2 + 1 de outOfZone en t0+405s; 0 duplicados)
    expect(rawLines.length).toBe(7);

    const replayed = await replayRawFramesFromDisk(dir, {
      providerId: 'TRADIER_WS',
      symbol: 'AAPL',
    });
    expect(replayed.length).toBe(7);
    expect(replayed.map((f) => f.receiveTimeUtcMs)).toEqual([
      t0 - 120_000,
      t0 - 60_000,
      t0,
      t0 + 30_000,
      t0 + 90_000,
      t0 + 350_000,
      t0 + 405_000,
    ]);

    const episodesOnDisk = await readEpisodesFromDisk(dir);
    expect(episodesOnDisk.length).toBe(5);
    expect(episodesOnDisk.map((e) => e.triggerClass)).toEqual([
      'ZONE_TOUCH_CONFIRMED',
      'ZONE_TOUCH_UNCONFIRMED',
      'OUT_OF_ZONE_CONTROL',
      'REGIME_STRATIFIED_SAMPLE',
      'FEED_ANOMALY_EVENT',
    ]);
    for (const ep of episodesOnDisk) {
      expect(ep.schemaVersion).toBe(1);
      expect(ep.regimeTag).toBe('EXPERIMENT_ONLY');
      expect(ep.executionAuthorized).toBe(false);
    }

    const markoutsOnDisk = await readMarkoutsFromDisk(dir);
    expect(markoutsOnDisk.length).toBe(1);
    expect(markoutsOnDisk[0]?.regimeTag).toBe('EXPERIMENT_ONLY');
    expect(markoutsOnDisk[0]?.executionAuthorized).toBe(false);

    // 6) Aislamiento estricto de errores de I/O (fallo de disco nunca lanza excepción)
    const failingFs: LoggerFsOps = {
      mkdir: () => Promise.reject(new Error('ENOSPC: simulated disk full')),
      appendFile: () => Promise.reject(new Error('ENOSPC: simulated disk full')),
    };
    const faultyLogger = new EventTriggeredMicrostructureLogger({
      storageDir: dir,
      fsOps: failingFs,
    });
    faultyLogger.recordFrame(makeUsEnvelope(t0, 100.0, 100, 100.02, 100, 1), 'HEALTHY');
    faultyLogger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'AAPL',
      providerId: 'TRADIER_WS',
      triggerClass: 'FEED_ANOMALY_EVENT',
      intendedSide: 0,
      zoneId: null,
      zoneCreatedAtUtcMs: null,
      triggerUtcMs: t0,
      feedStateAtTrigger: 'STALE',
    });
    await expect(faultyLogger.flush()).resolves.toBeUndefined();
    const diag = faultyLogger.getDiagnostics();
    expect(diag.ioErrorCount).toBeGreaterThanOrEqual(1);
    expect(diag.lastIoErrorMessage).toContain('ENOSPC');
  });

  it('reconstruye bit-a-bit GV-01 (L1 OFI) y GV-03 (Price-Aligned MLOFI) desde frames .jsonl.gz leídos de disco', async () => {
    const dir = await createTempDir('qot-f2-3-replay-');
    const logger = new EventTriggeredMicrostructureLogger({ storageDir: dir });
    const baseMs = Date.UTC(2025, 10, 21, 16, 0, 0);

    // Secuencia exacta GV-01 (t0..t5)
    const gv01Quotes = [
      { bidPrice: 50.0, bidSize: 400, askPrice: 50.02, askSize: 600 },
      { bidPrice: 50.0, bidSize: 700, askPrice: 50.02, askSize: 600 },
      { bidPrice: 50.01, bidSize: 200, askPrice: 50.02, askSize: 600 },
      { bidPrice: 50.01, bidSize: 200, askPrice: 50.03, askSize: 500 },
      { bidPrice: 50.0, bidSize: 300, askPrice: 50.03, askSize: 500 },
      { bidPrice: 50.0, bidSize: 300, askPrice: 50.02, askSize: 400 },
    ] as const;

    for (let i = 0; i < gv01Quotes.length; i += 1) {
      const q = gv01Quotes[i];
      if (q === undefined) {
        continue;
      }
      const rxMs = baseMs - (gv01Quotes.length - 1 - i) * 1_000;
      logger.recordFrame(
        {
          providerId: 'TRADIER_WS',
          universeId: 'US_FULL',
          symbol: 'SPY',
          eventType: 'QUOTE',
          eventTimeUtcMs: rxMs - 10,
          receiveTimeUtcMs: rxMs,
          sessionPhase: 'CONTINUOUS',
          providerSeq: i + 1,
          sizeUnit: 'SHARES',
          bestBid: q.bidPrice,
          bestBidSize: q.bidSize,
          bestAsk: q.askPrice,
          bestAskSize: q.askSize,
        },
        'HEALTHY',
      );
    }
    logger.triggerEvent({
      universe: 'US_FULL',
      symbol: 'SPY',
      providerId: 'TRADIER_WS',
      triggerClass: 'ZONE_TOUCH_CONFIRMED',
      intendedSide: 1,
      zoneId: 'SPY_AVWAP',
      zoneCreatedAtUtcMs: baseMs - 600_000,
      triggerUtcMs: baseMs,
      feedStateAtTrigger: 'HEALTHY',
    });

    // Secuencia exacta GV-03 (t0 -> t1 en PRIMARY_XOMS_WS / BYMA_LITE)
    const gv03T0Bids = [
      { price: 6000, size: 1000 },
      { price: 5995, size: 500 },
      { price: 5990, size: 800 },
      { price: 5985, size: 400 },
      { price: 5980, size: 1200 },
    ];
    const gv03T1Bids = [
      { price: 5995, size: 500 },
      { price: 5990, size: 800 },
      { price: 5985, size: 400 },
      { price: 5980, size: 1200 },
      { price: 5975, size: 600 },
    ];
    const gv03Asks = [
      { price: 6010, size: 700 },
      { price: 6015, size: 900 },
      { price: 6020, size: 600 },
      { price: 6025, size: 500 },
      { price: 6030, size: 1000 },
    ];

    logger.recordFrame(
      {
        providerId: 'PRIMARY_XOMS_WS',
        universeId: 'BYMA_LITE',
        symbol: 'GGAL',
        eventType: 'BOOK_SNAPSHOT',
        eventTimeUtcMs: baseMs - 5_100,
        receiveTimeUtcMs: baseMs - 5_000,
        sessionPhase: 'CONTINUOUS',
        providerSeq: 1,
        sizeUnit: 'SHARES',
        bids: gv03T0Bids,
        asks: gv03Asks,
      },
      'HEALTHY',
    );
    logger.recordFrame(
      {
        providerId: 'PRIMARY_XOMS_WS',
        universeId: 'BYMA_LITE',
        symbol: 'GGAL',
        eventType: 'BOOK_SNAPSHOT',
        eventTimeUtcMs: baseMs - 100,
        receiveTimeUtcMs: baseMs,
        sessionPhase: 'CONTINUOUS',
        providerSeq: 2,
        sizeUnit: 'SHARES',
        bids: gv03T1Bids,
        asks: gv03Asks,
      },
      'HEALTHY',
    );
    logger.triggerEvent({
      universe: 'BYMA_LITE',
      symbol: 'GGAL',
      providerId: 'PRIMARY_XOMS_WS',
      triggerClass: 'ZONE_TOUCH_CONFIRMED',
      intendedSide: -1,
      zoneId: 'GGAL_ZONE_6000',
      zoneCreatedAtUtcMs: baseMs - 900_000,
      triggerUtcMs: baseMs,
      feedStateAtTrigger: 'HEALTHY',
    });

    await logger.flush();

    // Replay GV-01 desde disco y recomputación bit-a-bit de L1 OFI
    const replayedUs = await replayRawFramesFromDisk(dir, {
      providerId: 'TRADIER_WS',
      symbol: 'SPY',
      universeId: 'US_FULL',
    });
    expect(replayedUs.length).toBe(6);

    const recomputedOfiSteps: number[] = [];
    let recomputedCumOfi = 0;
    for (let i = 1; i < replayedUs.length; i += 1) {
      const prevEnv = replayedUs[i - 1]?.envelope;
      const currEnv = replayedUs[i]?.envelope;
      if (prevEnv === undefined || currEnv === undefined) {
        throw new Error('Missing replayed envelope');
      }
      const step = computeL1OfiStep(
        {
          bidPrice: prevEnv.bestBid ?? Number.NaN,
          bidSize: prevEnv.bestBidSize ?? Number.NaN,
          askPrice: prevEnv.bestAsk ?? Number.NaN,
          askSize: prevEnv.bestAskSize ?? Number.NaN,
        },
        {
          bidPrice: currEnv.bestBid ?? Number.NaN,
          bidSize: currEnv.bestBidSize ?? Number.NaN,
          askPrice: currEnv.bestAsk ?? Number.NaN,
          askSize: currEnv.bestAskSize ?? Number.NaN,
        },
        true,
        0.01,
      );
      recomputedOfiSteps.push(step);
      recomputedCumOfi += step;
    }
    expect(recomputedOfiSteps).toEqual([300, 200, 600, -200, -400]);
    expect(recomputedCumOfi).toBe(500);

    // Replay GV-03 desde disco y recomputación bit-a-bit de Price-Aligned MLOFI
    const replayedByma = await replayRawFramesFromDisk(dir, {
      providerId: 'PRIMARY_XOMS_WS',
      symbol: 'GGAL',
      universeId: 'BYMA_LITE',
    });
    expect(replayedByma.length).toBe(2);
    const prevByma = replayedByma[0]?.envelope;
    const currByma = replayedByma[1]?.envelope;
    if (prevByma === undefined || currByma === undefined) {
      throw new Error('Missing BYMA replayed frames');
    }
    const recomputedMlofi = computePriceAlignedMlofi(
      prevByma.bids ?? [],
      prevByma.asks ?? [],
      currByma.bids ?? [],
      currByma.asks ?? [],
      true,
      0.01,
    );
    expect(recomputedMlofi).toBe(-1000);
  });
});

describe('F2-3 · Determinismo byte-a-byte e independencia del oráculo Python', () => {
  it('regenera fixtures/microstructure_logger_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False', () => {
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
    const parsed = JSON.parse(rawText) as MicrostructureLoggerFixture;
    expect(parsed.meta.piece).toBe('F2-3');
  });
});
