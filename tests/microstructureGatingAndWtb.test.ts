/**
 * Suite dedicada Pieza F2-1 — Máquina de Salud de Feed (7 Estados),
 * Pre-Trade Walk-the-Book L2 y Núcleo Microestructural (GV-01..GV-05).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  beginFeedRecovery,
  BYMA_L1_CONCENTRATION_ALERT_THRESHOLD,
  BYMA_L2_MIN_DEPTH_LEVELS,
  classifyLeeReadyStrict,
  computeBboSpreadState,
  computeL1OfiStep,
  computePriceAlignedMlofi,
  computeQueueImbalance,
  computeWalkTheBookCost,
  computeWeightedMidPrice,
  computeWobiEconomicDistance,
  createEmptyCvdState,
  createFeedState,
  createPurgedCvdState,
  evaluateFreshness,
  evaluateMetricGate,
  evaluateMetricGateFromFeed,
  EXPERIMENTAL_METRIC_IDS,
  getFeedTtlMs,
  getMetricGovernance,
  getWarmupPolicy,
  ingestFeedEvent,
  LOCKED_OR_CROSSED_PERSISTENCE_LIMIT_MS,
  markFeedDisconnected,
  PRE_TRADE_CONTROL_METRIC_IDS,
  safePriceCmp,
  toBboSpreadStateDto,
  toCvdMetricDto,
  toDtoNullable,
  toScalarMetricDto,
  toWalkTheBookCostDto,
  updateCvdState,
  type FeedState,
  type FeedTransitionState,
  type InstrumentKind,
  type L1Quote,
  type MicrostructureMetricId,
  type OrderSide,
  type PriceLevel,
  type ProviderId,
  type SizeUnit,
  type UniverseId,
} from '../src/core/microstructure/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'fixtures', 'microstructure_gating_reference.json');
const GENERATOR_PATH = resolve(REPO_ROOT, 'tools', 'gen_microstructure_gating_fixture.py');
const TOLERANCE = 1e-9;
const JSON_FORBIDDEN_TOKEN = /(?<=[:,[])\s*(?:NaN|-?Infinity|undefined)(?=\s*[,\]}])/;

interface FixtureQuote extends L1Quote {
  readonly label: string;
}

interface FixtureTrade {
  readonly tradePrice: number;
  readonly tradeSize: number;
  readonly bidPrice: number;
  readonly askPrice: number;
  readonly quoteHealthy: boolean;
  readonly isCancelOrCorrection: boolean;
}

interface FixtureCvdExpected {
  readonly signs: readonly (-1 | 0 | 1)[];
  readonly vBuy: number;
  readonly vSell: number;
  readonly vUnclass: number;
  readonly totalVolume: number;
  readonly cvd: number;
  readonly unclassifiedShare: number;
}

interface FixtureWtbExpected {
  readonly executedQty: number;
  readonly coverage: number;
  readonly executableFull: boolean;
  readonly vwapPrice: number;
  readonly arrivalMidPrice: number;
  readonly notionalValue: number;
  readonly visibleSlippageBps: number;
  readonly totalCostBps: number;
  readonly level1ConcentrationRatio: number;
  readonly isPartialLowerBound: boolean;
  readonly highLevel1ConcentrationAlert: boolean;
}

interface FixtureWtbInput {
  readonly side: OrderSide;
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
  readonly targetQty: number;
  readonly contractMultiplier: number;
  readonly feeBps: number;
  readonly arrivalMidPrice?: number;
}

interface MicrostructureGatingFixture {
  readonly meta: {
    readonly schemaVersion: number;
    readonly piece: string;
    readonly oracle: string;
    readonly tolerance: number;
    readonly goldenVectors: readonly string[];
  };
  readonly gv01: {
    readonly tick: number;
    readonly quotes: readonly FixtureQuote[];
    readonly expected: {
      readonly ofiSteps: readonly (number | null)[];
      readonly cumOfiThroughT5: number;
      readonly wmidSteps: readonly (number | null)[];
      readonly wmidT1: number;
      readonly queueImbalanceSteps: readonly (number | null)[];
    };
    readonly antisymmetry: {
      readonly mirrorMid: number;
      readonly reflectedQuotes: readonly FixtureQuote[];
      readonly expectedOfiSteps: readonly (number | null)[];
      readonly expectedCumOfiThroughT5: number;
      readonly expectedWmidSteps: readonly (number | null)[];
      readonly expectedQueueImbalanceSteps: readonly (number | null)[];
    };
  };
  readonly gv02: {
    readonly tick: number;
    readonly ieee754MidDiagnostic: {
      readonly bid: number;
      readonly ask: number;
      readonly naiveMid: number;
      readonly naiveMidStrictlyGreaterThan5001: boolean;
      readonly safeCmp5001VsNaiveMid: number;
    };
    readonly trades: readonly FixtureTrade[];
    readonly expected: FixtureCvdExpected;
    readonly cancelCorrectionScenario: {
      readonly trades: readonly FixtureTrade[];
      readonly expected: FixtureCvdExpected;
    };
    readonly unhealthyQuoteScenario: {
      readonly trades: readonly FixtureTrade[];
      readonly expected: FixtureCvdExpected;
    };
  };
  readonly gv03: {
    readonly tick: number;
    readonly t0Bids: readonly PriceLevel[];
    readonly t1Bids: readonly PriceLevel[];
    readonly asks: readonly PriceLevel[];
    readonly expected: {
      readonly bidFloor: number;
      readonly askCeil: number;
      readonly deltaBid: number;
      readonly deltaAsk: number;
      readonly mlofiAligned: number;
      readonly rejectedNaiveRankMlofi: number;
    };
    readonly l5BoundaryInvariance: {
      readonly t1BidsHugeL5: readonly PriceLevel[];
      readonly expected: {
        readonly mlofiAligned: number;
        readonly rejectedNaiveRankMlofi: number;
      };
    };
    readonly askWipeScenario: {
      readonly t1AsksWiped: readonly PriceLevel[];
      readonly expected: {
        readonly mlofiAligned: number;
        readonly rejectedNaiveRankMlofi: number;
      };
    };
  };
  readonly gv04: {
    readonly lambdaBps: number;
    readonly bids: readonly PriceLevel[];
    readonly asksNormal: readonly PriceLevel[];
    readonly asksIlliquid: readonly PriceLevel[];
    readonly expectedNormal: {
      readonly mid: number;
      readonly wBid: number;
      readonly wAsk: number;
      readonly wobiDist: number;
    };
    readonly expectedIlliquid: {
      readonly mid: number;
      readonly wBid: number;
      readonly wAsk: number;
      readonly wobiDist: number;
    };
    readonly rescaleFactors: readonly number[];
  };
  readonly gv05: {
    readonly caseA_ggalEquityFull: {
      readonly input: FixtureWtbInput;
      readonly expected: FixtureWtbExpected;
    };
    readonly caseB_ggalEquityPartial: {
      readonly input: FixtureWtbInput;
      readonly expected: FixtureWtbExpected;
    };
    readonly caseC_ggalOptionFull: {
      readonly input: FixtureWtbInput;
      readonly expected: FixtureWtbExpected;
    };
    readonly caseD_quoteFadingStress: {
      readonly input: FixtureWtbInput;
      readonly expected: FixtureWtbExpected;
      readonly slippageDeltaVsCaseABps: number;
    };
    readonly caseE_sellSideHighL1Concentration: {
      readonly input: FixtureWtbInput;
      readonly expected: FixtureWtbExpected;
    };
    readonly monotonicityLadder: readonly {
      readonly targetQty: number;
      readonly expected: FixtureWtbExpected;
    }[];
  };
  readonly feedPolicy: {
    readonly warmupPolicies: readonly {
      readonly providerId: ProviderId;
      readonly universeId: UniverseId;
      readonly minWarmupMs: number;
      readonly minValidUpdates: number;
      readonly maxLagMs: number;
    }[];
    readonly ttlByUniverseMs: readonly {
      readonly providerId: ProviderId;
      readonly universeId: UniverseId;
      readonly instrumentKind: InstrumentKind;
      readonly ttlMs: number;
    }[];
    readonly lockedOrCrossedPersistenceLimitMs: number;
    readonly bymaL2MinDepthLevels: number;
    readonly governance: {
      readonly experimentalMetrics: readonly MicrostructureMetricId[];
      readonly preTradeControls: Readonly<Record<string, string>>;
    };
  };
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as MicrostructureGatingFixture;

function resolvePythonExecutable(): string {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const candidate of candidates) {
    try {
      const out = execFileSync(candidate, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (out.includes('Python 3')) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error('No working Python 3 interpreter found in PATH');
}

function expectClose(actual: number, expected: number, tol = TOLERANCE): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
}

function warmupTradierToHealthy(
  symbol: string,
  universeId: 'US_FULL' | 'ADR_DUAL',
  startUtcMs: number,
  sizeUnit: SizeUnit = 'SHARES',
): FeedTransitionState {
  let state = createFeedState({
    providerId: 'TRADIER_WS',
    universeId,
    symbol,
    defaultSizeUnit: sizeUnit,
    createdAtUtcMs: startUtcMs - 1_000,
  });

  // 20 actualizaciones válidas repartidas en 30_000 ms exactos (dt = 1_579 ms excepto último)
  for (let i = 0; i < 20; i += 1) {
    const rxMs = i === 19 ? startUtcMs + 30_000 : startUtcMs + i * 1_500;
    const step = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId,
      symbol,
      eventType: 'QUOTE',
      eventTimeUtcMs: rxMs - 100,
      receiveTimeUtcMs: rxMs,
      sessionPhase: 'CONTINUOUS',
      providerSeq: i + 1,
      sizeUnit,
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(step.accepted).toBe(true);
    state = step.state;
  }
  expect(state.state).toBe('HEALTHY');
  return state;
}

function warmupPrimaryXomsToHealthy(
  symbol: string,
  universeId: 'BYMA_LITE' | 'BYMA_OPTIONS' | 'GGAL_SPECIALIST',
  instrumentKind: InstrumentKind,
  startUtcMs: number,
): FeedTransitionState {
  let state = createFeedState({
    providerId: 'PRIMARY_XOMS_WS',
    universeId,
    symbol,
    instrumentKind,
    createdAtUtcMs: startUtcMs - 1_000,
  });

  const bids = fixture.gv03.t0Bids;
  const asks = fixture.gv03.asks;

  // 5 snapshots L2 válidos en 60_000 ms (dt = 15_000 ms)
  for (let i = 0; i < 5; i += 1) {
    const rxMs = startUtcMs + i * 15_000;
    const step = ingestFeedEvent(state, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId,
      symbol,
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: rxMs - 250,
      receiveTimeUtcMs: rxMs,
      sessionPhase: 'CONTINUOUS',
      providerSeq: i + 1,
      bids,
      asks,
    });
    expect(step.accepted).toBe(true);
    state = step.state;
  }
  expect(state.state).toBe('HEALTHY');
  return state;
}

describe('F2-1 · Golden Test Vectors (GV-01..GV-05) contra Oráculo Python (<= 1e-9)', () => {
  it('GV-01: L1 OFI exacto, cumOfi(t5)=500, WMid(t1), locked/crossed -> NaN/null y antisimetría', () => {
    const { tick, quotes, expected, antisymmetry } = fixture.gv01;

    // Verificación serie original t0..t7
    let cumOfi = 0;
    for (let i = 0; i < quotes.length; i += 1) {
      const curr = quotes[i];
      if (curr === undefined) {
        throw new Error('Missing quote');
      }

      const wmid = computeWeightedMidPrice(curr, true, tick);
      const qi = computeQueueImbalance(curr, true, tick);
      const expWmid = expected.wmidSteps[i];
      const expQi = expected.queueImbalanceSteps[i];

      if (expWmid === null || expWmid === undefined) {
        expect(Number.isNaN(wmid)).toBe(true);
        expect(toDtoNullable(wmid)).toBeNull();
      } else {
        expectClose(wmid, expWmid);
      }

      if (expQi === null || expQi === undefined) {
        expect(Number.isNaN(qi)).toBe(true);
        expect(toDtoNullable(qi)).toBeNull();
      } else {
        expectClose(qi, expQi);
      }

      if (i > 0) {
        const prev = quotes[i - 1];
        if (prev === undefined) {
          throw new Error('Missing prev quote');
        }
        const ofi = computeL1OfiStep(prev, curr, true, tick);
        const expOfi = expected.ofiSteps[i];
        if (expOfi === null || expOfi === undefined) {
          expect(Number.isNaN(ofi)).toBe(true);
          expect(toDtoNullable(ofi)).toBeNull();
        } else {
          expectClose(ofi, expOfi);
          if (i <= 5) {
            cumOfi += ofi;
          }
        }
      }
    }

    expectClose(cumOfi, expected.cumOfiThroughT5);
    expectClose(cumOfi, 500.0);

    const t1 = quotes[1];
    if (t1 === undefined) {
      throw new Error('Missing t1');
    }
    expectClose(computeWeightedMidPrice(t1, true, tick), expected.wmidT1);
    expectClose(computeWeightedMidPrice(t1, true, tick), 50.010769230769, 1e-9);

    // Unhealthy y entradas inválidas -> NaN sin fallbacks silenciosos
    const t0 = quotes[0];
    if (t0 === undefined) {
      throw new Error('Missing t0');
    }
    expect(Number.isNaN(computeL1OfiStep(t0, t1, false, tick))).toBe(true);
    expect(Number.isNaN(computeWeightedMidPrice(t1, false, tick))).toBe(true);
    expect(Number.isNaN(computeQueueImbalance(t1, false, tick))).toBe(true);
    expect(
      Number.isNaN(
        computeWeightedMidPrice({ bidPrice: 50, bidSize: 0, askPrice: 50.02, askSize: 0 }, true, tick),
      ),
    ).toBe(true);
    expect(
      Number.isNaN(
        computeL1OfiStep(t0, { bidPrice: 50, bidSize: -1, askPrice: 50.02, askSize: 600 }, true, tick),
      ),
    ).toBe(true);

    // Invariante de antisimetría al intercambiar bid/ask reflejados alrededor de M
    const reflected = antisymmetry.reflectedQuotes;
    let reflectedCumOfi = 0;
    for (let i = 0; i < reflected.length; i += 1) {
      const rq = reflected[i];
      const oq = quotes[i];
      if (rq === undefined || oq === undefined) {
        throw new Error('Missing reflected quote');
      }

      const rWmid = computeWeightedMidPrice(rq, true, tick);
      const oWmid = computeWeightedMidPrice(oq, true, tick);
      const rQi = computeQueueImbalance(rq, true, tick);
      const oQi = computeQueueImbalance(oq, true, tick);
      const expRWmid = antisymmetry.expectedWmidSteps[i];
      const expRQi = antisymmetry.expectedQueueImbalanceSteps[i];

      if (expRWmid === null || expRWmid === undefined) {
        expect(Number.isNaN(rWmid)).toBe(true);
      } else {
        expectClose(rWmid, expRWmid);
        expectClose(rWmid + oWmid, 2 * antisymmetry.mirrorMid);
      }

      if (expRQi === null || expRQi === undefined) {
        expect(Number.isNaN(rQi)).toBe(true);
      } else {
        expectClose(rQi, expRQi);
        expectClose(rQi, -oQi);
      }

      if (i > 0) {
        const rPrev = reflected[i - 1];
        const oPrev = quotes[i - 1];
        if (rPrev === undefined || oPrev === undefined) {
          throw new Error('Missing prev');
        }
        const rOfi = computeL1OfiStep(rPrev, rq, true, tick);
        const oOfi = computeL1OfiStep(oPrev, oq, true, tick);
        const expROfi = antisymmetry.expectedOfiSteps[i];
        if (expROfi === null || expROfi === undefined) {
          expect(Number.isNaN(rOfi)).toBe(true);
        } else {
          expectClose(rOfi, expROfi);
          expectClose(rOfi, -oOfi);
          if (i <= 5) {
            reflectedCumOfi += rOfi;
          }
        }
      }
    }
    expectClose(reflectedCumOfi, antisymmetry.expectedCumOfiThroughT5);
    expectClose(reflectedCumOfi, -cumOfi);
  });

  it('GV-02: Lee-Ready estricto + defensa contra bug binario IEEE-754 + conservación exacta de volumen', () => {
    const { tick, ieee754MidDiagnostic, trades, expected, cancelCorrectionScenario, unhealthyQuoteScenario } =
      fixture.gv02;

    // Confirma que IEEE-754 nativo produce 0.5*(50.00+50.02) > 50.01 y safePriceCmp lo neutraliza
    const naiveMid = 0.5 * (ieee754MidDiagnostic.bid + ieee754MidDiagnostic.ask);
    expect(naiveMid > 50.01).toBe(ieee754MidDiagnostic.naiveMidStrictlyGreaterThan5001);
    expect(safePriceCmp(50.01, naiveMid, tick)).toBe(0);

    const runScenario = (seq: readonly FixtureTrade[], exp: FixtureCvdExpected): void => {
      let cvdState = createEmptyCvdState();
      const signs: (-1 | 0 | 1)[] = [];
      for (const tr of seq) {
        const sign = classifyLeeReadyStrict({
          tradePrice: tr.tradePrice,
          bidPrice: tr.bidPrice,
          askPrice: tr.askPrice,
          prevTradePrice: cvdState.prevTradePrice,
          quoteHealthy: tr.quoteHealthy,
          isCancelOrCorrection: tr.isCancelOrCorrection,
          tick,
        });
        signs.push(sign);
        cvdState = updateCvdState(cvdState, {
          tradePrice: tr.tradePrice,
          tradeSize: tr.tradeSize,
          bidPrice: tr.bidPrice,
          askPrice: tr.askPrice,
          prevTradePrice: cvdState.prevTradePrice,
          quoteHealthy: tr.quoteHealthy,
          isCancelOrCorrection: tr.isCancelOrCorrection,
          tick,
        });
        expect(cvdState.lastSign).toBe(sign);
      }

      expect(signs).toEqual(exp.signs);
      expectClose(cvdState.vBuy, exp.vBuy);
      expectClose(cvdState.vSell, exp.vSell);
      expectClose(cvdState.vUnclass, exp.vUnclass);
      expectClose(cvdState.totalVolume, exp.totalVolume);
      expectClose(cvdState.cvd, exp.cvd);
      expectClose(cvdState.unclassifiedShare, exp.unclassifiedShare);
      // Conservación exacta V_buy + V_sell + V_unclass === V_total
      expectClose(cvdState.vBuy + cvdState.vSell + cvdState.vUnclass, cvdState.totalVolume);
    };

    runScenario(trades, expected);
    runScenario(cancelCorrectionScenario.trades, cancelCorrectionScenario.expected);
    runScenario(unhealthyQuoteScenario.trades, unhealthyQuoteScenario.expected);

    // Estado purgado NaN jamás acumula ni vuelve silenciosamente a 0
    const purged = createPurgedCvdState();
    const afterPurged = updateCvdState(purged, {
      tradePrice: 50.02,
      tradeSize: 100,
      bidPrice: 50.0,
      askPrice: 50.02,
      prevTradePrice: Number.NaN,
      quoteHealthy: true,
      tick,
    });
    expect(Number.isNaN(afterPurged.cvd)).toBe(true);
    expect(Number.isNaN(afterPurged.vBuy)).toBe(true);
    expect(Number.isNaN(afterPurged.totalVolume)).toBe(true);
  });

  it('GV-03: Price-Aligned Boundary-Safe MLOFI (-1000 exacto, rechaza -3900) e invarianza a borde L5', () => {
    const { tick, t0Bids, t1Bids, asks, expected, l5BoundaryInvariance, askWipeScenario } =
      fixture.gv03;

    // Copia para probar inmutabilidad de argumentos (incluso desordenados)
    const unsortedT0Bids = [...t0Bids].reverse();
    const unsortedAsks = [...asks].reverse();
    const snapshotBefore = JSON.stringify({ unsortedT0Bids, unsortedAsks });

    const mlofi = computePriceAlignedMlofi(unsortedT0Bids, unsortedAsks, t1Bids, asks, true, tick);
    expect(JSON.stringify({ unsortedT0Bids, unsortedAsks })).toBe(snapshotBefore);

    expectClose(mlofi, expected.mlofiAligned);
    expectClose(mlofi, -1000.0);
    // Rechazo explícito del fallo de conteo fantasma por ranking (-3900)
    expect(Math.abs(mlofi - expected.rejectedNaiveRankMlofi)).toBeGreaterThan(2800);

    // Invarianza exacta a cambios arbitrarios en el borde L5 recién revelado (5975)
    const mlofiHugeL5 = computePriceAlignedMlofi(
      t0Bids,
      asks,
      l5BoundaryInvariance.t1BidsHugeL5,
      asks,
      true,
      tick,
    );
    expectClose(mlofiHugeL5, l5BoundaryInvariance.expected.mlofiAligned);
    expectClose(mlofiHugeL5, mlofi);

    // Caso simétrico de barrido de ask L1
    const mlofiAskWipe = computePriceAlignedMlofi(
      t0Bids,
      asks,
      t0Bids,
      askWipeScenario.t1AsksWiped,
      true,
      tick,
    );
    expectClose(mlofiAskWipe, askWipeScenario.expected.mlofiAligned);

    // Casos inválidos -> NaN
    expect(Number.isNaN(computePriceAlignedMlofi(t0Bids, asks, t1Bids, asks, false, tick))).toBe(true);
    expect(Number.isNaN(computePriceAlignedMlofi([], asks, t1Bids, asks, true, tick))).toBe(true);
    expect(
      Number.isNaN(
        computePriceAlignedMlofi(
          t0Bids,
          [{ price: 6000, size: 700 }], // locked
          t1Bids,
          asks,
          true,
          tick,
        ),
      ),
    ).toBe(true);
  });

  it('GV-04: WOBI por distancia económica (normal vs ilíquido, acotado [-1,+1], invariante a reescalado)', () => {
    const { lambdaBps, bids, asksNormal, asksIlliquid, expectedNormal, expectedIlliquid, rescaleFactors } =
      fixture.gv04;

    const wobiNormal = computeWobiEconomicDistance(bids, asksNormal, true, lambdaBps);
    const wobiIlliquid = computeWobiEconomicDistance(bids, asksIlliquid, true, lambdaBps);

    expectClose(wobiNormal, expectedNormal.wobiDist);
    expectClose(wobiNormal, 0.033878100185, 1e-9);
    expectClose(wobiIlliquid, expectedIlliquid.wobiDist);
    expectClose(wobiIlliquid, 0.484893058111, 1e-9);

    expect(wobiNormal).toBeGreaterThanOrEqual(-1);
    expect(wobiNormal).toBeLessThanOrEqual(1);
    expect(wobiIlliquid).toBeGreaterThanOrEqual(-1);
    expect(wobiIlliquid).toBeLessThanOrEqual(1);
    expect(wobiIlliquid).toBeGreaterThan(wobiNormal);

    // Invarianza exacta a reescalado homogéneo positivo de cantidades
    for (const factor of rescaleFactors) {
      const scaledBids = bids.map((l) => ({ price: l.price, size: l.size * factor }));
      const scaledNormal = asksNormal.map((l) => ({ price: l.price, size: l.size * factor }));
      const scaledIlliquid = asksIlliquid.map((l) => ({ price: l.price, size: l.size * factor }));

      expectClose(computeWobiEconomicDistance(scaledBids, scaledNormal, true, lambdaBps), wobiNormal);
      expectClose(
        computeWobiEconomicDistance(scaledBids, scaledIlliquid, true, lambdaBps),
        wobiIlliquid,
      );
    }

    // Inválidos -> NaN
    expect(Number.isNaN(computeWobiEconomicDistance(bids, asksNormal, false, lambdaBps))).toBe(true);
    expect(Number.isNaN(computeWobiEconomicDistance([], asksNormal, true, lambdaBps))).toBe(true);
    expect(Number.isNaN(computeWobiEconomicDistance(bids, asksNormal, true, -0.05))).toBe(true);
    expect(
      Number.isNaN(computeWobiEconomicDistance(bids, [{ price: 5999, size: 700 }], true, lambdaBps)),
    ).toBe(true);
  });

  it('GV-05: Walk-the-Book equity full/partial, opción mult=100, quote fading, SELL+L1 alert y monotonicidad', () => {
    const assertWtbMatch = (
      input: FixtureWtbInput,
      exp: FixtureWtbExpected,
    ): ReturnType<typeof computeWalkTheBookCost> => {
      const actual = computeWalkTheBookCost(input);
      expectClose(actual.executedQty, exp.executedQty);
      expectClose(actual.coverage, exp.coverage);
      expect(actual.executableFull).toBe(exp.executableFull);
      expectClose(actual.vwapPrice, exp.vwapPrice);
      expectClose(actual.arrivalMidPrice, exp.arrivalMidPrice);
      expectClose(actual.notionalValue, exp.notionalValue);
      expectClose(actual.visibleSlippageBps, exp.visibleSlippageBps);
      expectClose(actual.totalCostBps, exp.totalCostBps);
      expectClose(actual.level1ConcentrationRatio, exp.level1ConcentrationRatio);
      expect(actual.isPartialLowerBound).toBe(exp.isPartialLowerBound);
      expect(actual.highLevel1ConcentrationAlert).toBe(exp.highLevel1ConcentrationAlert);
      return actual;
    };

    const resA = assertWtbMatch(
      fixture.gv05.caseA_ggalEquityFull.input,
      fixture.gv05.caseA_ggalEquityFull.expected,
    );
    expect(resA.executableFull).toBe(true);
    expect(resA.isPartialLowerBound).toBe(false);

    const resB = assertWtbMatch(
      fixture.gv05.caseB_ggalEquityPartial.input,
      fixture.gv05.caseB_ggalEquityPartial.expected,
    );
    expect(resB.executableFull).toBe(false);
    expect(resB.isPartialLowerBound).toBe(true);
    expectClose(resB.coverage, 0.74);

    const resC = assertWtbMatch(
      fixture.gv05.caseC_ggalOptionFull.input,
      fixture.gv05.caseC_ggalOptionFull.expected,
    );
    expectClose(resC.vwapPrice, 257.5);
    expectClose(resC.notionalValue, 2_060_000);

    const resD = assertWtbMatch(
      fixture.gv05.caseD_quoteFadingStress.input,
      fixture.gv05.caseD_quoteFadingStress.expected,
    );
    expect(resD.visibleSlippageBps).toBeGreaterThan(resA.visibleSlippageBps);
    expectClose(
      resD.visibleSlippageBps - resA.visibleSlippageBps,
      fixture.gv05.caseD_quoteFadingStress.slippageDeltaVsCaseABps,
    );
    expect(resD.visibleSlippageBps).toBeGreaterThan(19.98);
    expect(resD.visibleSlippageBps).toBeLessThan(19.99);

    const resE = assertWtbMatch(
      fixture.gv05.caseE_sellSideHighL1Concentration.input,
      fixture.gv05.caseE_sellSideHighL1Concentration.expected,
    );
    expect(resE.level1ConcentrationRatio).toBeGreaterThan(BYMA_L1_CONCENTRATION_ALERT_THRESHOLD);
    expect(resE.highLevel1ConcentrationAlert).toBe(true);

    // Monotonicidad no decreciente en Q
    let prevVwap = Number.NEGATIVE_INFINITY;
    let prevSlip = Number.NEGATIVE_INFINITY;
    for (const rung of fixture.gv05.monotonicityLadder) {
      const r = assertWtbMatch(
        {
          ...fixture.gv05.caseA_ggalEquityFull.input,
          targetQty: rung.targetQty,
        },
        rung.expected,
      );
      expect(r.vwapPrice).toBeGreaterThanOrEqual(prevVwap - TOLERANCE);
      expect(r.visibleSlippageBps).toBeGreaterThanOrEqual(prevSlip - TOLERANCE);
      prevVwap = r.vwapPrice;
      prevSlip = r.visibleSlippageBps;
    }

    // Inválidos (libro vacío, locked/crossed, Q<=0, mult<=0, fee<0, !healthy) -> NaN en todos los numéricos
    const invalidCases = [
      { ...fixture.gv05.caseA_ggalEquityFull.input, asks: [] },
      { ...fixture.gv05.caseA_ggalEquityFull.input, bids: [] },
      {
        ...fixture.gv05.caseA_ggalEquityFull.input,
        bids: [{ price: 6010, size: 1000 }], // locked
      },
      { ...fixture.gv05.caseA_ggalEquityFull.input, targetQty: 0 },
      { ...fixture.gv05.caseA_ggalEquityFull.input, contractMultiplier: 0 },
      { ...fixture.gv05.caseA_ggalEquityFull.input, feeBps: -1 },
      { ...fixture.gv05.caseA_ggalEquityFull.input, healthy: false },
    ];
    for (const invalid of invalidCases) {
      const r = computeWalkTheBookCost(invalid);
      expect(Number.isNaN(r.executedQty)).toBe(true);
      expect(Number.isNaN(r.coverage)).toBe(true);
      expect(Number.isNaN(r.vwapPrice)).toBe(true);
      expect(Number.isNaN(r.arrivalMidPrice)).toBe(true);
      expect(Number.isNaN(r.notionalValue)).toBe(true);
      expect(Number.isNaN(r.visibleSlippageBps)).toBe(true);
      expect(Number.isNaN(r.totalCostBps)).toBe(true);
      expect(Number.isNaN(r.level1ConcentrationRatio)).toBe(true);
      expect(r.executableFull).toBe(false);
    }
  });
});

describe('F2-1 · Máquina de Salud de Feed (7 Estados), Aislamiento, Purgas y TTLs', () => {
  it('verifica políticas exactas de warmup, lag, persistencia locked/crossed, L2 mínimo y TTL por universo', () => {
    expect(LOCKED_OR_CROSSED_PERSISTENCE_LIMIT_MS).toBe(
      fixture.feedPolicy.lockedOrCrossedPersistenceLimitMs,
    );
    expect(BYMA_L2_MIN_DEPTH_LEVELS).toBe(fixture.feedPolicy.bymaL2MinDepthLevels);

    for (const wp of fixture.feedPolicy.warmupPolicies) {
      const actual = getWarmupPolicy(wp.providerId, wp.universeId);
      expect(actual.minWarmupMs).toBe(wp.minWarmupMs);
      expect(actual.minValidUpdates).toBe(wp.minValidUpdates);
      expect(actual.maxLagMs).toBe(wp.maxLagMs);
    }

    for (const ttl of fixture.feedPolicy.ttlByUniverseMs) {
      expect(getFeedTtlMs(ttl.providerId, ttl.universeId, ttl.instrumentKind)).toBe(ttl.ttlMs);
    }

    expect(Number.isNaN(getFeedTtlMs('IAMC_EOD', 'BYMA_OPTIONS', 'OPTION'))).toBe(true);
  });

  it('recorre el ciclo completo CONNECTING -> WARMUP -> HEALTHY -> DEGRADED -> STALE -> DISCONNECTED -> RECOVERING -> WARMUP', () => {
    const t0 = 1_700_000_000_000;
    let state = createFeedState({
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      defaultSizeUnit: 'SHARES',
      createdAtUtcMs: t0 - 500,
    });
    expect(state.state).toBe('CONNECTING');
    expect(Number.isNaN(state.cumOfi)).toBe(true);
    expect(Number.isNaN(state.cvdState.cvd)).toBe(true);

    // Quote bloqueado en CONNECTING no inicia WARMUP
    const lockedInitial = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 - 50,
      receiveTimeUtcMs: t0,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 1,
      sizeUnit: 'SHARES',
      bestBid: 50.02,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(lockedInitial.state.state).toBe('CONNECTING');
    expect(lockedInitial.state.reasonCodes).toContain('LOCKED_OR_CROSSED_BOOK');

    // Primer quote válido -> CONNECTING -> WARMUP
    const firstValid = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0,
      receiveTimeUtcMs: t0 + 100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 1,
      sizeUnit: 'SHARES',
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(firstValid.transition?.fromState).toBe('CONNECTING');
    expect(firstValid.transition?.toState).toBe('WARMUP');
    state = firstValid.state;
    expect(state.state).toBe('WARMUP');
    expect(Number.isNaN(state.cumOfi)).toBe(true);

    // 18 updates más hasta t0 + 28_000 (< 30_000 ms y < 20 updates) -> sigue en WARMUP
    for (let i = 1; i <= 18; i += 1) {
      const rxMs = t0 + 100 + i * 1_500;
      const step = ingestFeedEvent(state, {
        providerId: 'TRADIER_WS',
        universeId: 'US_FULL',
        symbol: 'AAPL',
        eventType: 'QUOTE',
        eventTimeUtcMs: rxMs - 100,
        receiveTimeUtcMs: rxMs,
        sessionPhase: 'CONTINUOUS',
        providerSeq: i + 1,
        sizeUnit: 'SHARES',
        bestBid: 50.0,
        bestBidSize: 400,
        bestAsk: 50.02,
        bestAskSize: 600,
      });
      state = step.state;
      expect(state.state).toBe('WARMUP');
    }

    // Update #20 con lag excesivo (1_501 ms > 1_500 ms) NO promueve a HEALTHY
    const highLagStep = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 30_100 - 1_501,
      receiveTimeUtcMs: t0 + 30_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 20,
      sizeUnit: 'SHARES',
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(highLagStep.state.state).toBe('WARMUP');

    // Update #20 con sessionPhase PRE_OPEN_AUCTION tampoco promueve a HEALTHY
    const auctionStep = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 30_100 - 100,
      receiveTimeUtcMs: t0 + 30_100,
      sessionPhase: 'PRE_OPEN_AUCTION',
      providerSeq: 20,
      sizeUnit: 'SHARES',
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(auctionStep.state.state).toBe('WARMUP');

    // Update #20 cumpliendo los 5 requisitos simultáneamente -> WARMUP -> HEALTHY
    const promoted = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 30_100 - 100,
      receiveTimeUtcMs: t0 + 30_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 20,
      sizeUnit: 'SHARES',
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(promoted.transition?.fromState).toBe('WARMUP');
    expect(promoted.transition?.toState).toBe('HEALTHY');
    state = promoted.state;
    expect(state.cumOfi).toBe(0);
    expect(state.cvdState.cvd).toBe(0);

    // Acumula OFI (+300) y CVD (+100) en estado HEALTHY
    const qHealthy = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 31_000,
      receiveTimeUtcMs: t0 + 31_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 21,
      sizeUnit: 'SHARES',
      bestBid: 50.0,
      bestBidSize: 700,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    state = qHealthy.state;
    expect(state.lastOfiStep).toBe(300);
    expect(state.cumOfi).toBe(300);

    const trHealthy = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'TRADE',
      eventTimeUtcMs: t0 + 31_500,
      receiveTimeUtcMs: t0 + 31_600,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 22,
      sizeUnit: 'SHARES',
      tradePrice: 50.02,
      tradeSize: 100,
    });
    state = trHealthy.state;
    expect(state.cvdState.vBuy).toBe(100);
    expect(state.cvdState.cvd).toBe(100);

    // Brecha de secuencia (22 -> 24) -> HEALTHY -> DEGRADED con purga obligatoria
    const seqGap = ingestFeedEvent(state, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 32_000,
      receiveTimeUtcMs: t0 + 32_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 24,
      sizeUnit: 'SHARES',
      bestBid: 50.01,
      bestBidSize: 800,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(seqGap.transition?.fromState).toBe('HEALTHY');
    expect(seqGap.transition?.toState).toBe('DEGRADED');
    expect(seqGap.transition?.accumulatorsReset).toBe(true);
    state = seqGap.state;
    expect(state.state).toBe('DEGRADED');
    expect(state.accumulatorsReset).toBe(true);
    expect(state.reasonCodes).toContain('SEQUENCE_GAP_OR_OUT_OF_ORDER');
    expect(state.prevBook).toBeNull();
    expect(Number.isNaN(state.cumOfi)).toBe(true);
    expect(Number.isNaN(state.lastOfiStep)).toBe(true);
    expect(Number.isNaN(state.cvdState.cvd)).toBe(true);

    // Expiración de frescura TTL (5_000 ms en US_FULL desde último valid receive t0 + 31_600)
    const stillFresh = evaluateFreshness(state, t0 + 31_600 + 5_000);
    expect(stillFresh.state).toBe('DEGRADED');

    const stale = evaluateFreshness(state, t0 + 31_600 + 5_001);
    expect(stale.state).toBe('STALE');
    expect(stale.previousState).toBe('DEGRADED');
    expect(stale.reasonCodes).toContain('STALE_TTL_EXCEEDED');
    expect(Number.isNaN(stale.cumOfi)).toBe(true);
    expect(Number.isNaN(stale.cvdState.cvd)).toBe(true);

    // En STALE, toda métrica intradiaria fuerza ABSTAIN y null en DTO
    const staleGate = evaluateMetricGateFromFeed(stale, 'us_l1_ofi_tradier', t0 + 37_000);
    expect(staleGate.status).toBe('ABSTAIN');
    expect(staleGate.reasonCodes).toContain('STALE_TTL_EXCEEDED');
    expect(toScalarMetricDto(stale.cumOfi, staleGate).value).toBeNull();

    // STALE -> DISCONNECTED -> RECOVERING -> WARMUP
    const disconnected = markFeedDisconnected(stale, t0 + 38_000);
    expect(disconnected.state).toBe('DISCONNECTED');
    expect(disconnected.accumulatorsReset).toBe(true);
    expect(disconnected.reasonCodes).toContain('FEED_NOT_HEALTHY');

    // En DISCONNECTED no acepta quotes directamente sin iniciar recuperación
    const ignoredWhileDisconnected = ingestFeedEvent(disconnected, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 38_100,
      receiveTimeUtcMs: t0 + 38_200,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 1,
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(ignoredWhileDisconnected.accepted).toBe(false);
    expect(ignoredWhileDisconnected.state.state).toBe('DISCONNECTED');

    const recovering = beginFeedRecovery(disconnected, t0 + 39_000);
    expect(recovering.state).toBe('RECOVERING');
    expect(recovering.previousState).toBe('DISCONNECTED');
    expect(recovering.accumulatorsReset).toBe(true);
    expect(recovering.reasonCodes).toContain('FEED_NOT_HEALTHY');

    const backToWarmup = ingestFeedEvent(recovering, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'AAPL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 40_000,
      receiveTimeUtcMs: t0 + 40_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 1,
      sizeUnit: 'SHARES',
      bestBid: 50.0,
      bestBidSize: 400,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(backToWarmup.transition?.fromState).toBe('RECOVERING');
    expect(backToWarmup.transition?.toState).toBe('WARMUP');
    expect(backToWarmup.state.state).toBe('WARMUP');
    expect(backToWarmup.state.validUpdateCount).toBe(1);
    expect(Number.isNaN(backToWarmup.state.cumOfi)).toBe(true);
  });

  it('garantiza aislamiento estricto cross-vendor (rechaza mezcla PRIMARY_XOMS_WS + DATA912_REST)', () => {
    const t0 = 1_700_100_000_000;
    const xomsHealthy = warmupPrimaryXomsToHealthy('GGAL', 'BYMA_LITE', 'EQUITY', t0);
    const step1 = ingestFeedEvent(xomsHealthy, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: t0 + 61_000,
      receiveTimeUtcMs: t0 + 61_200,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 6,
      bids: fixture.gv03.t1Bids,
      asks: fixture.gv03.asks,
    });
    expect(step1.state.state).toBe('HEALTHY');
    expectClose(step1.state.lastMlofi, -1000.0);

    // Intento de contaminación cruzada desde DATA912_REST
    const contaminated = ingestFeedEvent(step1.state, {
      providerId: 'DATA912_REST',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 62_000,
      receiveTimeUtcMs: t0 + 62_100,
      sessionPhase: 'CONTINUOUS',
      isDelayedOrCached: true,
      bestBid: 6000,
      bestBidSize: 100,
      bestAsk: 6010,
      bestAskSize: 100,
    });
    expect(contaminated.accepted).toBe(false);
    expect(contaminated.rejectionReason).toBe('CROSS_PROVIDER_CONTAMINATION');
    expect(contaminated.transition).toBeNull();
    expect(contaminated.state.state).toBe('HEALTHY');
    expect(contaminated.state.rejectedCrossProviderCount).toBe(1);
    expectClose(contaminated.state.lastMlofi, -1000.0);
    expect(contaminated.state.lastProviderSeq).toBe(6);

    // También rechaza contaminación cruzada por símbolo distinto
    const wrongSymbol = ingestFeedEvent(step1.state, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'YPFD',
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: t0 + 62_000,
      receiveTimeUtcMs: t0 + 62_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 7,
      bids: fixture.gv03.t0Bids,
      asks: fixture.gv03.asks,
    });
    expect(wrongSymbol.accepted).toBe(false);
    expect(wrongSymbol.rejectionReason).toBe('SYMBOL_MISMATCH');
  });

  it('purga acumuladores ante evento fuera de orden, persistencia locked > 2_000 ms, delayed flag y L2 < 3 niveles', () => {
    const t0 = 1_700_200_000_000;

    // 1) Evento fuera de orden (eventTimeUtcMs_t < eventTimeUtcMs_{t-1})
    let usState = warmupTradierToHealthy('MSFT', 'US_FULL', t0);
    usState = ingestFeedEvent(usState, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'MSFT',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 31_000,
      receiveTimeUtcMs: t0 + 31_100,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 21,
      bestBid: 50.0,
      bestBidSize: 650,
      bestAsk: 50.02,
      bestAskSize: 600,
    }).state;
    expect(usState.cumOfi).toBe(250);

    const outOfOrder = ingestFeedEvent(usState, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'MSFT',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 30_500, // menor al previo 31_000
      receiveTimeUtcMs: t0 + 31_200,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 22,
      bestBid: 50.0,
      bestBidSize: 700,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(outOfOrder.state.state).toBe('DEGRADED');
    expect(outOfOrder.state.accumulatorsReset).toBe(true);
    expect(outOfOrder.state.reasonCodes).toContain('SEQUENCE_GAP_OR_OUT_OF_ORDER');
    expect(Number.isNaN(outOfOrder.state.cumOfi)).toBe(true);
    expect(outOfOrder.state.prevBook).toBeNull();

    // 2) Persistencia de libro locked/crossed <= 2_000 ms vs > 2_000 ms
    const locked1 = ingestFeedEvent(usState, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'MSFT',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 31_500,
      receiveTimeUtcMs: t0 + 31_600,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 22,
      bestBid: 50.02,
      bestBidSize: 650,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(locked1.state.state).toBe('HEALTHY');
    expect(locked1.state.reasonCodes).toContain('LOCKED_OR_CROSSED_BOOK');
    expect(Number.isNaN(locked1.state.lastOfiStep)).toBe(true);

    // Exactamente a +2_000 ms sigue en límite sin degradar todavía
    const lockedAtBoundary = evaluateFreshness(locked1.state, t0 + 31_600 + 2_000);
    expect(lockedAtBoundary.state).toBe('HEALTHY');

    // A +2_001 ms excede persistencia > 2_000 ms -> DEGRADED + purga
    const lockedExceeded = evaluateFreshness(locked1.state, t0 + 31_600 + 2_001);
    expect(lockedExceeded.state).toBe('DEGRADED');
    expect(lockedExceeded.accumulatorsReset).toBe(true);
    expect(lockedExceeded.reasonCodes).toContain('LOCKED_OR_CROSSED_BOOK');
    expect(Number.isNaN(lockedExceeded.cumOfi)).toBe(true);
    expect(lockedExceeded.prevBook).toBeNull();

    // 3) Fuente marcada isDelayedOrCached === true degrada inmediatamente
    const delayed = ingestFeedEvent(usState, {
      providerId: 'TRADIER_WS',
      universeId: 'US_FULL',
      symbol: 'MSFT',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 31_500,
      receiveTimeUtcMs: t0 + 31_600,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 22,
      isDelayedOrCached: true,
      bestBid: 50.0,
      bestBidSize: 650,
      bestAsk: 50.02,
      bestAskSize: 600,
    });
    expect(delayed.state.state).toBe('DEGRADED');
    expect(delayed.state.accumulatorsReset).toBe(true);
    expect(delayed.state.reasonCodes).toContain('POLLING_OR_DELAYED_SOURCE');
    expect(Number.isNaN(delayed.state.cumOfi)).toBe(true);

    // 4) PRIMARY_XOMS_WS con cobertura L2 < 3 puntas válidas -> DEGRADED + purga
    const xomsState = warmupPrimaryXomsToHealthy('GGAL', 'BYMA_LITE', 'EQUITY', t0);
    const shallowL2 = ingestFeedEvent(xomsState, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: t0 + 61_000,
      receiveTimeUtcMs: t0 + 61_200,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 6,
      bids: [
        { price: 6000, size: 1000 },
        { price: 5995, size: 500 },
      ],
      asks: fixture.gv03.asks,
    });
    expect(shallowL2.state.state).toBe('DEGRADED');
    expect(shallowL2.state.accumulatorsReset).toBe(true);
    expect(shallowL2.state.reasonCodes).toContain('INSUFFICIENT_DEPTH_COVERAGE');
    expect(Number.isNaN(shallowL2.state.lastMlofi)).toBe(true);
    expect(shallowL2.state.prevBook).toBeNull();
  });

  it('aplica TTL exactos por universo: 5s (US_FULL), 15s (ADR_DUAL), 30s (BYMA L2 acc), 60s (BYMA/GGAL opc), 25s (DATA912_REST)', () => {
    const t0 = 1_700_300_000_000;

    // 1) US_FULL: 5_000 ms
    const usFull = warmupTradierToHealthy('SPY', 'US_FULL', t0);
    expect(evaluateFreshness(usFull, usFull.lastValidUpdateReceiveUtcMs + 5_000).state).toBe('HEALTHY');
    expect(evaluateFreshness(usFull, usFull.lastValidUpdateReceiveUtcMs + 5_001).state).toBe('STALE');

    // 2) ADR_DUAL: 15_000 ms
    const adrDual = warmupTradierToHealthy('GGAL', 'ADR_DUAL', t0);
    expect(evaluateFreshness(adrDual, adrDual.lastValidUpdateReceiveUtcMs + 15_000).state).toBe('HEALTHY');
    expect(evaluateFreshness(adrDual, adrDual.lastValidUpdateReceiveUtcMs + 15_001).state).toBe('STALE');

    // 3) BYMA_LITE acciones (PRIMARY_XOMS_WS): 30_000 ms
    const bymaEq = warmupPrimaryXomsToHealthy('GGAL', 'BYMA_LITE', 'EQUITY', t0);
    expect(evaluateFreshness(bymaEq, bymaEq.lastValidUpdateReceiveUtcMs + 30_000).state).toBe('HEALTHY');
    expect(evaluateFreshness(bymaEq, bymaEq.lastValidUpdateReceiveUtcMs + 30_001).state).toBe('STALE');

    // 4) BYMA_OPTIONS y GGAL_SPECIALIST opciones: 60_000 ms
    const bymaOpt = warmupPrimaryXomsToHealthy('GFGC6000JU', 'BYMA_OPTIONS', 'OPTION', t0);
    expect(evaluateFreshness(bymaOpt, bymaOpt.lastValidUpdateReceiveUtcMs + 60_000).state).toBe('HEALTHY');
    expect(evaluateFreshness(bymaOpt, bymaOpt.lastValidUpdateReceiveUtcMs + 60_001).state).toBe('STALE');

    const ggalOpt = warmupPrimaryXomsToHealthy('GFGC6000JU', 'GGAL_SPECIALIST', 'OPTION', t0);
    expect(evaluateFreshness(ggalOpt, ggalOpt.lastValidUpdateReceiveUtcMs + 60_000).state).toBe('HEALTHY');
    expect(evaluateFreshness(ggalOpt, ggalOpt.lastValidUpdateReceiveUtcMs + 60_001).state).toBe('STALE');

    // 5) DATA912_REST: siempre DEGRADED con POLLING_OR_DELAYED_SOURCE, TTL 25_000 ms
    const d912Init = createFeedState({
      providerId: 'DATA912_REST',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      createdAtUtcMs: t0,
    });
    const d912Step = ingestFeedEvent(d912Init, {
      providerId: 'DATA912_REST',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'QUOTE',
      eventTimeUtcMs: t0 + 1_000,
      receiveTimeUtcMs: t0 + 1_500,
      sessionPhase: 'CONTINUOUS',
      bestBid: 6000,
      bestBidSize: 500,
      bestAsk: 6010,
      bestAskSize: 700,
    });
    expect(d912Step.state.state).toBe('DEGRADED');
    expect(d912Step.state.reasonCodes).toContain('POLLING_OR_DELAYED_SOURCE');
    expect(evaluateFreshness(d912Step.state, t0 + 1_500 + 25_000).state).toBe('DEGRADED');
    const d912Stale = evaluateFreshness(d912Step.state, t0 + 1_500 + 25_001);
    expect(d912Stale.state).toBe('STALE');
    expect(d912Stale.reasonCodes).toContain('STALE_TTL_EXCEEDED');
    expect(d912Stale.reasonCodes).toContain('POLLING_OR_DELAYED_SOURCE');
  });

  it('reinicia ventana de WARMUP ante brecha de secuencia y exige 60s / 5 updates / lag <= 2_500 ms en PRIMARY_XOMS_WS', () => {
    const t0 = 1_700_400_000_000;
    let xoms = createFeedState({
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      instrumentKind: 'EQUITY',
      createdAtUtcMs: t0 - 1_000,
    });

    // 3 snapshots válidos en WARMUP (seq 1, 2, 3)
    for (let i = 0; i < 3; i += 1) {
      const rxMs = t0 + i * 15_000;
      xoms = ingestFeedEvent(xoms, {
        providerId: 'PRIMARY_XOMS_WS',
        universeId: 'BYMA_LITE',
        symbol: 'GGAL',
        eventType: 'BOOK_SNAPSHOT',
        eventTimeUtcMs: rxMs - 300,
        receiveTimeUtcMs: rxMs,
        sessionPhase: 'CONTINUOUS',
        providerSeq: i + 1,
        bids: fixture.gv03.t0Bids,
        asks: fixture.gv03.asks,
      }).state;
    }
    expect(xoms.state).toBe('WARMUP');
    expect(xoms.validUpdateCount).toBe(3);

    // Brecha de secuencia en WARMUP (seq 3 -> 5) reinicia warmup y purga acumuladores
    const gappedWarmup = ingestFeedEvent(xoms, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: t0 + 45_000 - 300,
      receiveTimeUtcMs: t0 + 45_000,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 5,
      bids: fixture.gv03.t0Bids,
      asks: fixture.gv03.asks,
    }).state;
    expect(gappedWarmup.state).toBe('WARMUP');
    expect(gappedWarmup.accumulatorsReset).toBe(true);
    expect(gappedWarmup.validUpdateCount).toBe(0);
    expect(gappedWarmup.reasonCodes).toContain('SEQUENCE_GAP_OR_OUT_OF_ORDER');

    // Completa 4 snapshots limpios (seq 6..9) y prueba lag 2_501 ms (> 2_500 ms) en el 5º
    let clean = gappedWarmup;
    const tRestart = t0 + 50_000;
    for (let i = 0; i < 4; i += 1) {
      const rxMs = tRestart + i * 15_000;
      clean = ingestFeedEvent(clean, {
        providerId: 'PRIMARY_XOMS_WS',
        universeId: 'BYMA_LITE',
        symbol: 'GGAL',
        eventType: 'BOOK_SNAPSHOT',
        eventTimeUtcMs: rxMs - 300,
        receiveTimeUtcMs: rxMs,
        sessionPhase: 'CONTINUOUS',
        providerSeq: 6 + i,
        bids: fixture.gv03.t0Bids,
        asks: fixture.gv03.asks,
      }).state;
    }
    expect(clean.state).toBe('WARMUP');
    expect(clean.validUpdateCount).toBe(4);

    // 5º snapshot a +60_000 ms pero con lag 2_501 ms -> no promueve
    const highLagXoms = ingestFeedEvent(clean, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: tRestart + 60_000 - 2_501,
      receiveTimeUtcMs: tRestart + 60_000,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 10,
      bids: fixture.gv03.t0Bids,
      asks: fixture.gv03.asks,
    }).state;
    expect(highLagXoms.state).toBe('WARMUP');

    // 5º snapshot con lag exactamente 2_500 ms -> promueve a HEALTHY
    const healthyXoms = ingestFeedEvent(clean, {
      providerId: 'PRIMARY_XOMS_WS',
      universeId: 'BYMA_LITE',
      symbol: 'GGAL',
      eventType: 'BOOK_SNAPSHOT',
      eventTimeUtcMs: tRestart + 60_000 - 2_500,
      receiveTimeUtcMs: tRestart + 60_000,
      sessionPhase: 'CONTINUOUS',
      providerSeq: 10,
      bids: fixture.gv03.t0Bids,
      asks: fixture.gv03.asks,
    }).state;
    expect(healthyXoms.state).toBe('HEALTHY');
  });
});

describe('F2-1 · Matriz de Gating, Gobernanza Nivel 1 vs Nivel 3 y Frontera NaN/null DTO', () => {
  it('DATA912_REST devuelve DISABLED_UNSUPPORTED para todas las métricas secuenciales/orden L1/L2', () => {
    const blockedMetrics: readonly MicrostructureMetricId[] = [
      'us_l1_ofi_tradier',
      'us_l1_wmid',
      'us_l1_leeready_cvd',
      'byma_l2_multilevel_ofi_xoms',
      'byma_l2_wobi_dist',
      'byma_l2_walk_the_book_cost',
    ];

    for (const metricId of blockedMetrics) {
      const gate = evaluateMetricGate({
        metricId,
        feedState: 'DEGRADED',
        providerId: 'DATA912_REST',
        sizeUnit: 'SHARES',
        depthCoverage: 5,
        evaluatedAtUtcMs: 1_700_000_000_000,
      });
      expect(gate.status).toBe('DISABLED_UNSUPPORTED');
      expect(gate.reasonCodes).toContain('POLLING_OR_DELAYED_SOURCE');
      expect(toScalarMetricDto(123.45, gate).value).toBeNull();
    }

    // Control BBO en DATA912_REST se etiqueta DEGRADED (no VALID) y CONTEXT_ONLY
    const bboGate = evaluateMetricGate({
      metricId: 'bbo_spread_state',
      feedState: 'DEGRADED',
      providerId: 'DATA912_REST',
      sizeUnit: 'UNVERIFIED',
      depthCoverage: 1,
      evaluatedAtUtcMs: 1_700_000_000_000,
    });
    expect(bboGate.status).toBe('DEGRADED');
    expect(bboGate.regimeTag).toBe('CONTEXT_ONLY');
    expect(bboGate.isPreTradeControl).toBe(true);
  });

  it('TRADIER_WS con sizeUnit=UNVERIFIED fuerza ABSTAIN [UNVERIFIED_SIZE_UNITS] en OFI y WMid, pero habilita con unidad verificada', () => {
    for (const metricId of ['us_l1_ofi_tradier', 'us_l1_wmid'] as const) {
      const unverified = evaluateMetricGate({
        metricId,
        feedState: 'HEALTHY',
        providerId: 'TRADIER_WS',
        sizeUnit: 'UNVERIFIED',
        depthCoverage: 1,
        evaluatedAtUtcMs: 1_700_000_000_000,
      });
      expect(unverified.status).toBe('ABSTAIN');
      expect(unverified.reasonCodes).toEqual(['UNVERIFIED_SIZE_UNITS']);
      expect(unverified.regimeTag).toBe('EXPERIMENT_ONLY');
      expect(unverified.executionAuthorized).toBe(false);
      expect(toScalarMetricDto(300, unverified).value).toBeNull();

      const verified = evaluateMetricGate({
        metricId,
        feedState: 'HEALTHY',
        providerId: 'TRADIER_WS',
        sizeUnit: 'ROUND_LOTS_100',
        depthCoverage: 1,
        evaluatedAtUtcMs: 1_700_000_000_000,
      });
      expect(verified.status).toBe('VALID');
      expect(verified.reasonCodes).toEqual(['OK']);
      expect(verified.regimeTag).toBe('EXPERIMENT_ONLY');
      expect(verified.executionAuthorized).toBe(false);
      expect(toScalarMetricDto(300, verified).value).toBe(300);
    }

    // Alta proporción de volumen no clasificado (GV-02: 0.35 > 0.30) fuerza ABSTAIN
    const highUnclassGate = evaluateMetricGate({
      metricId: 'us_l1_leeready_cvd',
      feedState: 'HEALTHY',
      providerId: 'TRADIER_WS',
      sizeUnit: 'SHARES',
      depthCoverage: 1,
      unclassifiedVolumeShare: 0.35,
      evaluatedAtUtcMs: 1_700_000_000_000,
    });
    expect(highUnclassGate.status).toBe('ABSTAIN');
    expect(highUnclassGate.reasonCodes).toEqual(['HIGH_UNCLASSIFIED_VOLUME_SHARE']);
    expect(highUnclassGate.regimeTag).toBe('EXPERIMENT_ONLY');
    expect(highUnclassGate.executionAuthorized).toBe(false);

    // IAMC_EOD devuelve DISABLED_UNSUPPORTED con NO_INTRADAY_HISTORY en métricas intradiarias
    const iamcGate = evaluateMetricGate({
      metricId: 'byma_l2_walk_the_book_cost',
      feedState: 'DEGRADED',
      providerId: 'IAMC_EOD',
      sizeUnit: 'OPTION_CONTRACTS_100',
      depthCoverage: 0,
      evaluatedAtUtcMs: 1_700_000_000_000,
    });
    expect(iamcGate.status).toBe('DISABLED_UNSUPPORTED');
    expect(iamcGate.reasonCodes).toContain('NO_INTRADAY_HISTORY');
  });

  it('cumple invariablemente la regla de gobernanza Nivel 1 vs Nivel 3 en todas las combinaciones', () => {
    const states: readonly FeedState[] = [
      'CONNECTING',
      'WARMUP',
      'HEALTHY',
      'DEGRADED',
      'STALE',
      'DISCONNECTED',
      'RECOVERING',
    ];
    const providers: readonly ProviderId[] = [
      'TRADIER_WS',
      'PRIMARY_XOMS_WS',
      'DATA912_REST',
      'IAMC_EOD',
    ];
    const units: readonly SizeUnit[] = ['SHARES', 'ROUND_LOTS_100', 'OPTION_CONTRACTS_100', 'UNVERIFIED'];

    // Todas las señales microestructurales experimentales: SIEMPRE EXPERIMENT_ONLY y executionAuthorized: false
    for (const metricId of EXPERIMENTAL_METRIC_IDS) {
      const spec = getMetricGovernance(metricId);
      expect(spec.regimeTag).toBe('EXPERIMENT_ONLY');
      expect(spec.executionAuthorized).toBe(false);
      expect(spec.isPreTradeControl).toBe(false);
      expect(spec.governanceLevel).toBe('LEVEL_3_EXPERIMENTAL');

      for (const feedState of states) {
        for (const providerId of providers) {
          for (const sizeUnit of units) {
            const gate = evaluateMetricGate({
              metricId,
              feedState,
              providerId,
              sizeUnit,
              depthCoverage: 5,
            });
            expect(gate.regimeTag).toBe('EXPERIMENT_ONLY');
            expect(gate.executionAuthorized).toBe(false);
            expect(gate.isPreTradeControl).toBe(false);
          }
        }
      }
    }

    // Solo los 3 controles pre-trade Nivel 1 llevan PRODUCTION / CONTEXT_ONLY
    expect(PRE_TRADE_CONTROL_METRIC_IDS).toEqual([
      'feed_health_state',
      'bbo_spread_state',
      'byma_l2_walk_the_book_cost',
    ]);
    for (const metricId of PRE_TRADE_CONTROL_METRIC_IDS) {
      const spec = getMetricGovernance(metricId);
      expect(spec.governanceLevel).toBe('LEVEL_1_PRE_TRADE_CONTROL');
      expect(spec.isPreTradeControl).toBe(true);
      expect(spec.regimeTag).toBe(fixture.feedPolicy.governance.preTradeControls[metricId]);
    }
  });

  it('traduce NaN/±Infinity a null únicamente en la frontera DTO preservando 0 y sin tokens inválidos en JSON', () => {
    expect(toDtoNullable(Number.NaN)).toBeNull();
    expect(toDtoNullable(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toDtoNullable(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(Object.is(toDtoNullable(0), 0)).toBe(true);
    expect(Object.is(toDtoNullable(-0), 0)).toBe(true);
    expect(toDtoNullable(-450)).toBe(-450);

    const wtbGate = evaluateMetricGate({
      metricId: 'byma_l2_walk_the_book_cost',
      feedState: 'HEALTHY',
      providerId: 'PRIMARY_XOMS_WS',
      sizeUnit: 'SHARES',
      depthCoverage: 5,
      evaluatedAtUtcMs: 1_700_000_000_000,
    });
    const wtbDto = toWalkTheBookCostDto(
      computeWalkTheBookCost(fixture.gv05.caseA_ggalEquityFull.input),
      wtbGate,
    );
    expect(wtbDto.status).toBe('VALID');
    expect(wtbDto.regimeTag).toBe('PRODUCTION');
    expect(wtbDto.vwapPrice).not.toBeNull();

    const wtbInvalidDto = toWalkTheBookCostDto(
      computeWalkTheBookCost({ ...fixture.gv05.caseA_ggalEquityFull.input, asks: [] }),
      wtbGate,
    );
    expect(wtbInvalidDto.vwapPrice).toBeNull();
    expect(wtbInvalidDto.totalCostBps).toBeNull();

    const cvdGate = evaluateMetricGate({
      metricId: 'us_l1_leeready_cvd',
      feedState: 'HEALTHY',
      providerId: 'TRADIER_WS',
      sizeUnit: 'SHARES',
      depthCoverage: 1,
      evaluatedAtUtcMs: 1_700_000_000_000,
    });
    const cvdDto = toCvdMetricDto(createPurgedCvdState(), cvdGate);
    expect(cvdDto.cvd).toBeNull();
    expect(cvdDto.regimeTag).toBe('EXPERIMENT_ONLY');
    expect(cvdDto.executionAuthorized).toBe(false);

    const bboGate = evaluateMetricGate({
      metricId: 'bbo_spread_state',
      feedState: 'HEALTHY',
      providerId: 'TRADIER_WS',
      sizeUnit: 'SHARES',
      depthCoverage: 1,
      evaluatedAtUtcMs: 1_700_000_000_000,
    });
    const bboOk = computeBboSpreadState(
      { bidPrice: 50.0, bidSize: 400, askPrice: 50.02, askSize: 600 },
      true,
    );
    const bboDto = toBboSpreadStateDto(bboOk, bboGate);
    expect(bboDto.regimeTag).toBe('CONTEXT_ONLY');
    expect(bboDto.midPrice).not.toBeNull();

    const serialized = JSON.stringify({ wtbDto, wtbInvalidDto, cvdDto, bboDto });
    expect(serialized).not.toMatch(JSON_FORBIDDEN_TOKEN);
  });
});

describe('F2-1 · Determinismo byte-a-byte e independencia del oráculo Python', () => {
  it('regenera fixtures/microstructure_gating_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False', () => {
    const scriptSource = readFileSync(GENERATOR_PATH, 'utf8');
    expect(scriptSource).toContain('allow_nan=False');
    expect(scriptSource).not.toMatch(
      /^\s*(?:import|from)\s+(?!__future__|fractions|json|math|pathlib|typing)\w+/m,
    );
    expect(scriptSource).not.toMatch(/subprocess|os\.system|src\/core|src\/server/);

    const beforeBytes = readFileSync(FIXTURE_PATH);
    const beforeHash = createHash('sha256').update(beforeBytes).digest('hex');

    const py = resolvePythonExecutable();
    execFileSync(py, [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });

    const afterBytes = readFileSync(FIXTURE_PATH);
    const afterHash = createHash('sha256').update(afterBytes).digest('hex');
    expect(afterHash).toBe(beforeHash);

    const rawText = afterBytes.toString('utf8');
    expect(rawText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const parsed = JSON.parse(rawText) as MicrostructureGatingFixture;
    expect(parsed.meta.piece).toBe('F2-1');
    expect(parsed.meta.goldenVectors).toEqual(['GV-01', 'GV-02', 'GV-03', 'GV-04', 'GV-05']);
  });
});
