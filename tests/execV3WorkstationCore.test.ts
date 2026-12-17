import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicClientOrderId,
  computeReduceComboQty,
  computeRegimeTpSl,
  computeSpyBetaDeltaHedge,
  convertTpSlTarget,
  evaluateDefinedRisk,
  evaluatePortfolioStressMatrix,
  evaluateRollTransition,
  evaluateThetaHarvestScanner,
  isOrderAction,
  planStrategyRoll,
  serializeAlpacaMlegOrder,
} from '../src/core/execution/index.js';
import type {
  ComputeRegimeTpSlInput,
  ConvertTpSlTargetInput,
  EvaluateRollTransitionInput,
  LegSide,
  PortfolioStressMatrixInput,
  PriceType,
  RollQuoteLegInput,
  SpyBetaDeltaHedgeInput,
  ThetaHarvestComboInput,
} from '../src/core/execution/index.js';
import {
  evaluateViableStrategyCandidate,
  rankViableStrategies,
  type ViableChainExpiryInput,
  type ViableStrategyCandidateInput,
} from '../src/core/options/strategyViabilityRanker.js';
import type { NetEdgeStrategyKind } from '../src/core/options/netEdgeEvaluator.js';
import type { OpraQuoteQuality } from '../src/core/opraOptionIntegrity.js';
import type { V22VrpRegime } from '../src/core/volatility/v22PromotedEngine.js';

interface FixturePayload {
  readonly schemaVersion: string;
  readonly reduceComboQty: readonly {
    readonly id: string;
    readonly input: { readonly openComboQty: number; readonly reduceLots: number };
    readonly expected: Record<string, unknown>;
  }[];
  readonly riskGateRoll: readonly {
    readonly id: string;
    readonly input: {
      readonly action: 'ROLL';
      readonly strategyId: string;
      readonly qty: number;
      readonly priceType: PriceType;
      readonly limitPriceAbsMicros: string;
      readonly todayEt: string;
      readonly buyingPowerMicros: string;
      readonly equityMicros: string;
      readonly maxRiskPerTradePct: string;
      readonly openPositionsBySymbol: readonly (readonly [string, number])[];
      readonly legs: readonly { readonly symbol: string; readonly side: LegSide; readonly ratioQty: number }[];
    };
    readonly expected: Record<string, unknown>;
  }[];
  readonly regimeTpSl: readonly {
    readonly id: string;
    readonly input: {
      readonly strategyFamily: ComputeRegimeTpSlInput['strategyFamily'];
      readonly openNetDebitMicros: string;
      readonly widthPerUnitMicros: string | null;
      readonly qty: number;
      readonly multiplier: number;
      readonly comboTickMicros: string;
      readonly dteDays: number;
      readonly roundTripFeesMicros: string;
      readonly comboSpreadMicros: string;
      readonly gammaRegime: ComputeRegimeTpSlInput['gammaRegime'];
      readonly v22Regime: V22VrpRegime;
      readonly daysToEarnings: number | null;
      readonly isEventVolThesis: boolean;
      readonly t0Pricing?: {
        readonly spot: number;
        readonly rate: number;
        readonly dividendYield: number;
        readonly model: 'american' | 'european';
        readonly legs: readonly {
          readonly contractType: 'call' | 'put';
          readonly strike: number;
          readonly quantity: number;
          readonly iv: number;
          readonly timeToExpiry: number;
          readonly entryPrice: number;
        }[];
      };
    };
    readonly expected: Record<string, unknown>;
  }[];
  readonly convertTpSl: readonly {
    readonly id: string;
    readonly input: {
      readonly mode: ConvertTpSlTargetInput['mode'];
      readonly openNetDebitMicros: string;
      readonly qty: number;
      readonly multiplier: number;
      readonly comboTickMicros: string;
      readonly roundTripFeesMicros: string;
      readonly valueMicros?: string;
      readonly pctValue?: number;
    };
    readonly expected: Record<string, unknown>;
  }[];
  readonly rollTransitions: readonly {
    readonly id: string;
    readonly input: {
      readonly strategyId: string;
      readonly openQty: number;
      readonly multiplier: number;
      readonly tradeDate: string;
      readonly buyingPowerMicros: string;
      readonly equityMicros: string;
      readonly maxRiskPerTradePct: string;
      readonly currentLegs: readonly RollQuoteLegInput[];
      readonly targetOpenLegs: readonly RollQuoteLegInput[];
    };
    readonly expected: Record<string, unknown>;
  }[];
  readonly viableCandidates: readonly {
    readonly id: string;
    readonly input: {
      readonly netEdgeKind: NetEdgeStrategyKind;
      readonly spot: number;
      readonly tradeDate: string;
      readonly h5DailyVariance: number | null;
      readonly v22Regime: V22VrpRegime;
      readonly nlvUsd: number;
      readonly availableFundsUsd: number;
      readonly maxRiskPctOfNlv: number;
      readonly legs: readonly {
        readonly symbol: string;
        readonly contractType: 'C' | 'P';
        readonly side: LegSide;
        readonly ratioQty: number;
        readonly strike: number;
        readonly expiration: string;
        readonly dte: number;
        readonly bid: number;
        readonly ask: number;
        readonly bidSize: number | null;
        readonly askSize: number | null;
        readonly quoteQuality?: OpraQuoteQuality;
        readonly iv?: number | null;
        readonly tradeCount60s?: number | null;
      }[];
    };
    readonly expected: Record<string, unknown>;
  }[];
  readonly portfolioStress: readonly {
    readonly id: string;
    readonly input: {
      readonly spySpotShocksPct: readonly number[];
      readonly ivShocksPts: readonly number[];
      readonly mutedPositionIds: readonly string[];
      readonly account: {
        readonly cashBalanceMicros: string;
        readonly maintenanceMarginReqMicros: string;
        readonly allowLeaps: boolean;
      };
      readonly positions: PortfolioStressMatrixInput['positions'];
    };
    readonly expected: Record<string, unknown>;
  }[];
  readonly spyBetaHedge: readonly {
    readonly id: string;
    readonly input: SpyBetaDeltaHedgeInput;
    readonly expected: Record<string, unknown>;
  }[];
  readonly thetaHarvest: {
    readonly input: readonly {
      readonly strategyId: string;
      readonly entryCreditPerUnitMicros: string;
      readonly currentCloseDebitPerUnitMicros: string;
      readonly widthPerUnitMicros: string;
      readonly openQty: number;
      readonly multiplier: number;
      readonly entryDteDays: number;
      readonly remainingDteDays: number;
      readonly netThetaDailyUsd: number;
      readonly estimatedExitFeesMicros: string;
    }[];
    readonly expected: readonly Record<string, unknown>[];
  };
}

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/exec_v3_workstation_reference.json', import.meta.url), 'utf8'),
) as FixturePayload;

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  for (const child of Object.values(value) as unknown[]) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

function assertParity(actual: unknown, expected: unknown, tol = 1e-9, path = 'root'): void {
  if (typeof actual === 'bigint') {
    expect(actual.toString(), path).toBe(expected);
    return;
  }
  if (typeof actual === 'number') {
    if (expected === 'NaN') {
      expect(Number.isNaN(actual), `${path} expected NaN, got ${String(actual)}`).toBe(true);
      return;
    }
    expect(typeof expected, path).toBe('number');
    expect(Number.isFinite(actual), `${path} finite`).toBe(true);
    const ref = expected as number;
    const diff = Math.abs(actual - ref);
    if (Math.abs(ref) > 1) {
      expect(diff / Math.abs(ref), `${path} rel diff (${String(actual)} vs ${String(ref)})`).toBeLessThanOrEqual(tol);
    } else {
      expect(diff, `${path} abs diff (${String(actual)} vs ${String(ref)})`).toBeLessThanOrEqual(tol);
    }
    return;
  }
  if (Array.isArray(actual)) {
    expect(Array.isArray(expected), path).toBe(true);
    const expArr = expected as readonly unknown[];
    expect(actual.length, `${path}.length`).toBe(expArr.length);
    for (let i = 0; i < actual.length; i += 1) {
      assertParity(actual[i], expArr[i], tol, `${path}[${String(i)}]`);
    }
    return;
  }
  if (typeof actual === 'object' && actual !== null && typeof expected === 'object' && expected !== null) {
    const actRec = actual as Record<string, unknown>;
    const expRec = expected as Record<string, unknown>;
    for (const [k, expVal] of Object.entries(expRec)) {
      assertParity(actRec[k], expVal, tol, `${path}.${k}`);
    }
    return;
  }
  expect(actual, path).toEqual(expected);
}

describe('EXEC-V3-P1 pure quantitative workstation engines vs independent Python stdlib oracle', () => {
  it('loads canonical v1 fixture schema', () => {
    expect(fixture.schemaVersion).toBe('exec_v3_workstation_v1');
  });

  describe('OrderAction ROLL & computeReduceComboQty (riskGate)', () => {
    it('recognizes ROLL in OrderAction & clientOrderId while rejecting ROLL in legacy Alpaca mleg serializer', () => {
      expect(isOrderAction('ROLL')).toBe(true);
      const cid = buildDeterministicClientOrderId({
        env: 'PAPER',
        strategyId: 'nvda-bp-1',
        action: 'ROLL',
        nonce: 'r01',
      });
      expect(cid).toBe('qot_PAPER_nvda-bp-1_ROLL_r01');
      expect(() =>
        buildDeterministicClientOrderId({
          env: 'PAPER',
          strategyId: 'bad_ROLL_id',
          action: 'OPEN',
          nonce: 'r01',
        }),
      ).toThrow('INVALID_CLIENT_ORDER_ID');

      expect(() =>
        serializeAlpacaMlegOrder({
          env: 'PAPER',
          strategyId: 'nvda-bp-1',
          action: 'ROLL',
          nonce: 'r01',
          qty: 1,
          type: 'limit',
          priceType: 'CREDIT',
          limitPriceAbs: '0.35',
          legs: [
            { symbol: 'NVDA261218P00114000', side: 'buy', ratioQty: 1, positionIntent: 'buy_to_close' },
            { symbol: 'NVDA270115P00114000', side: 'sell', ratioQty: 1, positionIntent: 'sell_to_open' },
          ],
        }),
      ).toThrow('INVALID_POSITION_INTENT');
    });

    for (const vec of fixture.reduceComboQty) {
      it(`computeReduceComboQty / ${vec.id}`, () => {
        const frozen = deepFreeze(structuredClone(vec.input));
        const res = computeReduceComboQty(frozen.openComboQty, frozen.reduceLots);
        assertParity(res, vec.expected);
      });
    }

    for (const vec of fixture.riskGateRoll) {
      it(`evaluateDefinedRisk(ROLL) / ${vec.id}`, () => {
        const frozen = deepFreeze(structuredClone(vec.input));
        const openMap = new Map(frozen.openPositionsBySymbol);
        const res = evaluateDefinedRisk({
          action: frozen.action,
          strategyId: frozen.strategyId,
          qty: frozen.qty,
          legs: frozen.legs,
          priceType: frozen.priceType,
          limitPriceAbsMicros: BigInt(frozen.limitPriceAbsMicros),
          todayEt: frozen.todayEt,
          openPositionsBySymbol: openMap,
          buyingPowerMicros: BigInt(frozen.buyingPowerMicros),
          equityMicros: BigInt(frozen.equityMicros),
          maxRiskPerTradePct: frozen.maxRiskPerTradePct,
        });
        expect([...openMap]).toEqual(frozen.openPositionsBySymbol);
        assertParity(res, vec.expected);
      });
    }
  });

  describe('regimeTpSlEngine & Triple Equivalence + T+0 Implied Spot', () => {
    for (const vec of fixture.regimeTpSl) {
      it(`computeRegimeTpSl / ${vec.id}`, () => {
        const raw = deepFreeze(structuredClone(vec.input));
        const input: ComputeRegimeTpSlInput = {
          strategyFamily: raw.strategyFamily,
          openNetDebitMicros: BigInt(raw.openNetDebitMicros),
          widthPerUnitMicros: raw.widthPerUnitMicros === null ? null : BigInt(raw.widthPerUnitMicros),
          qty: raw.qty,
          multiplier: raw.multiplier,
          comboTickMicros: BigInt(raw.comboTickMicros),
          dteDays: raw.dteDays,
          roundTripFeesMicros: BigInt(raw.roundTripFeesMicros),
          comboSpreadMicros: BigInt(raw.comboSpreadMicros),
          gammaRegime: raw.gammaRegime,
          v22Regime: raw.v22Regime,
          daysToEarnings: raw.daysToEarnings,
          isEventVolThesis: raw.isEventVolThesis,
          ...(raw.t0Pricing !== undefined ? { t0Pricing: raw.t0Pricing } : {}),
        };
        const res = computeRegimeTpSl(deepFreeze(input));
        // 1e-8 tolerance on American BS2002 quadrature implied-spot bisection (GL20 vs GL32), 0n on all Micros
        assertParity(res, vec.expected, 1e-7);
      });
    }

    for (const vec of fixture.convertTpSl) {
      it(`convertTpSlTarget / ${vec.id}`, () => {
        const raw = deepFreeze(structuredClone(vec.input));
        const input: ConvertTpSlTargetInput = {
          mode: raw.mode,
          openNetDebitMicros: BigInt(raw.openNetDebitMicros),
          qty: raw.qty,
          multiplier: raw.multiplier,
          comboTickMicros: BigInt(raw.comboTickMicros),
          roundTripFeesMicros: BigInt(raw.roundTripFeesMicros),
          ...(raw.valueMicros !== undefined ? { valueMicros: BigInt(raw.valueMicros) } : {}),
          ...(raw.pctValue !== undefined ? { pctValue: raw.pctValue } : {}),
        };
        const res = convertTpSlTarget(deepFreeze(input));
        assertParity(res, vec.expected);
      });
    }
  });

  describe('strategyRollEngine (atomic 4-leg BAG & 8-leg Iron Condor split)', () => {
    for (const vec of fixture.rollTransitions) {
      it(`evaluateRollTransition / ${vec.id}`, () => {
        const raw = deepFreeze(structuredClone(vec.input));
        const input: EvaluateRollTransitionInput = {
          strategyId: raw.strategyId,
          openQty: raw.openQty,
          multiplier: raw.multiplier,
          tradeDate: raw.tradeDate,
          buyingPowerMicros: BigInt(raw.buyingPowerMicros),
          equityMicros: BigInt(raw.equityMicros),
          maxRiskPerTradePct: raw.maxRiskPerTradePct,
          currentLegs: raw.currentLegs,
          targetOpenLegs: raw.targetOpenLegs,
        };
        const res = evaluateRollTransition(deepFreeze(input));
        assertParity(res, vec.expected);
      });
    }

    it('planStrategyRoll generates ROLL_OUT, ROLL_UNTESTED_SIDE, and ROLL_STRIKE_DEFEND candidates from live chain', () => {
      const chainExpiries = deepFreeze([
        {
          expiration: '2026-12-18',
          dte: 7,
          quotes: [
            { symbol: 'GLD261218P00185000', optionType: 'P' as const, strike: 185, bid: 0.18, ask: 0.22, bidSize: 30, askSize: 30 },
            { symbol: 'GLD261218P00188000', optionType: 'P' as const, strike: 188, bid: 0.34, ask: 0.38, bidSize: 30, askSize: 30 },
            { symbol: 'GLD261218P00190000', optionType: 'P' as const, strike: 190, bid: 0.44, ask: 0.48, bidSize: 30, askSize: 30 },
            { symbol: 'GLD261218P00193000', optionType: 'P' as const, strike: 193, bid: 0.94, ask: 0.98, bidSize: 30, askSize: 30 },
            { symbol: 'GLD261218C00205000', optionType: 'C' as const, strike: 205, bid: 1.40, ask: 1.46, bidSize: 30, askSize: 30 },
            { symbol: 'GLD261218C00210000', optionType: 'C' as const, strike: 210, bid: 0.50, ask: 0.56, bidSize: 30, askSize: 30 },
          ],
        },
        {
          expiration: '2027-01-15',
          dte: 35,
          quotes: [
            { symbol: 'GLD270115P00185000', optionType: 'P' as const, strike: 185, bid: 0.62, ask: 0.66, bidSize: 30, askSize: 30 },
            { symbol: 'GLD270115P00190000', optionType: 'P' as const, strike: 190, bid: 1.38, ask: 1.44, bidSize: 30, askSize: 30 },
            { symbol: 'GLD270115C00205000', optionType: 'C' as const, strike: 205, bid: 1.42, ask: 1.48, bidSize: 30, askSize: 30 },
            { symbol: 'GLD270115C00210000', optionType: 'C' as const, strike: 210, bid: 0.68, ask: 0.72, bidSize: 30, askSize: 30 },
          ],
        },
      ]);

      const plan = planStrategyRoll({
        strategyId: 'gld-ic-1',
        strategyType: 'IRON_CONDOR',
        underlying: 'GLD',
        spot: 201,
        openQty: 2,
        tradeDate: '2026-12-11',
        buyingPowerMicros: 2_000_000_000n,
        equityMicros: 10_000_000_000n,
        maxRiskPerTradePct: '15',
        currentLegs: [
          { symbol: 'GLD261218P00185000', side: 'buy', ratioQty: 1, bid: 0.18, ask: 0.22, bidSize: 30, askSize: 30 },
          { symbol: 'GLD261218P00190000', side: 'sell', ratioQty: 1, bid: 0.44, ask: 0.48, bidSize: 30, askSize: 30 },
          { symbol: 'GLD261218C00205000', side: 'sell', ratioQty: 1, bid: 1.40, ask: 1.46, bidSize: 30, askSize: 30 },
          { symbol: 'GLD261218C00210000', side: 'buy', ratioQty: 1, bid: 0.50, ask: 0.56, bidSize: 30, askSize: 30 },
        ],
        chainExpiries,
      });

      expect(plan.candidates.length).toBeGreaterThanOrEqual(2);
      const untested = plan.candidates.find((c) => c.rollKind === 'ROLL_UNTESTED_SIDE');
      expect(untested?.transition.ok).toBe(true);
      if (untested?.transition.ok) {
        expect(untested.transition.executionMode).toBe('ATOMIC_SINGLE_BAG');
        expect(untested.transition.transitionLegCount).toBe(4);
      }
      const fullOut = plan.candidates.find((c) => c.rollKind === 'ROLL_OUT');
      expect(fullOut?.transition.ok).toBe(true);
      if (fullOut?.transition.ok) {
        expect(fullOut.transition.executionMode).toBe('ATOMIC_WING_PAIR');
        expect(fullOut.transition.packetCount).toBe(2);
      }
    });
  });

  describe('strategyViabilityRanker', () => {
    for (const vec of fixture.viableCandidates) {
      it(`evaluateViableStrategyCandidate / ${vec.id}`, () => {
        const raw = deepFreeze(structuredClone(vec.input));
        const input: ViableStrategyCandidateInput = {
          presetFamily:
            raw.netEdgeKind === 'IRON_CONDOR'
              ? 'IRON_CONDOR'
              : raw.netEdgeKind === 'CALENDAR_DEBIT'
                ? 'CALENDAR_DEBIT'
                : 'BULL_PUT_CREDIT',
          thesis: raw.netEdgeKind === 'CALENDAR_DEBIT' ? 'VOLATILITY' : 'NEUTRAL',
          netEdgeKind: raw.netEdgeKind,
          spot: raw.spot,
          tradeDate: raw.tradeDate,
          v22:
            raw.h5DailyVariance !== null
              ? { h5DailyVariance: raw.h5DailyVariance, regimeLabel: raw.v22Regime }
              : null,
          nlvUsd: raw.nlvUsd,
          availableFundsUsd: raw.availableFundsUsd,
          maxRiskPctOfNlv: raw.maxRiskPctOfNlv,
          gammaRegime: 'POSITIVE',
          daysToEarnings: 25,
          legs: raw.legs,
        };
        const res = evaluateViableStrategyCandidate(deepFreeze(input));
        assertParity(res, vec.expected);
      });
    }

    it('rankViableStrategies discovers, filters, ranks by physical net-EV/risk, and degrades honestly to NaN without v2-2', () => {
      const expiries: readonly ViableChainExpiryInput[] = deepFreeze([
        {
          expiration: '2026-12-18',
          dte: 7,
          calls: [
            { symbol: 'SPY261218C00600000', strike: 600, bid: 4.10, ask: 4.20, bidSize: 50, askSize: 50, iv: 0.17, tradeCount60s: 20 },
            { symbol: 'SPY261218C00605000', strike: 605, bid: 2.05, ask: 2.13, bidSize: 50, askSize: 50, iv: 0.168, tradeCount60s: 18 },
            { symbol: 'SPY261218C00615000', strike: 615, bid: 0.72, ask: 0.76, bidSize: 40, askSize: 40, iv: 0.175, tradeCount60s: 15 },
            { symbol: 'SPY261218C00620000', strike: 620, bid: 0.34, ask: 0.38, bidSize: 40, askSize: 40, iv: 0.17, tradeCount60s: 12 },
          ],
          puts: [
            { symbol: 'SPY261218P00580000', strike: 580, bid: 0.36, ask: 0.40, bidSize: 40, askSize: 40, iv: 0.195, tradeCount60s: 12 },
            { symbol: 'SPY261218P00585000', strike: 585, bid: 0.76, ask: 0.80, bidSize: 40, askSize: 40, iv: 0.19, tradeCount60s: 16 },
            { symbol: 'SPY261218P00595000', strike: 595, bid: 2.15, ask: 2.23, bidSize: 50, askSize: 50, iv: 0.18, tradeCount60s: 18 },
            { symbol: 'SPY261218P00600000', strike: 600, bid: 4.05, ask: 4.15, bidSize: 50, askSize: 50, iv: 0.175, tradeCount60s: 22 },
            { symbol: 'SPY261218P00575000', strike: 575, bid: 0.20, ask: 0.20, bidSize: 10, askSize: 10, quoteQuality: 'LOCKED_QUOTE' as const },
          ],
        },
        {
          expiration: '2027-01-15',
          dte: 35,
          calls: [
            { symbol: 'SPY270115C00600000', strike: 600, bid: 9.10, ask: 9.24, bidSize: 45, askSize: 45, iv: 0.18, tradeCount60s: 20 },
          ],
          puts: [],
        },
      ]);

      const rankedWithV22 = rankViableStrategies({
        underlying: 'SPY',
        spot: 600,
        tradeDate: '2026-12-11',
        expiries,
        v22: { h5DailyVariance: (0.115 ** 2) / 252, regimeLabel: 'ELEVATED_VRP' },
        nlvUsd: 10_000,
        availableFundsUsd: 8_500,
        maxRiskPctOfNlv: 0.15,
        gammaRegime: 'POSITIVE',
        putWall: 586,
        callWall: 614,
        coneP05: 585.5,
        coneP95: 614.5,
        daysToEarnings: null,
        thesisFilter: 'OPTIMAL_TODAY',
      });

      expect(rankedWithV22.ranked.length).toBeGreaterThan(0);
      for (const item of rankedWithV22.ranked) {
        expect(item.evNetPhysicalMicros).not.toBeNull();
        expect((item.evNetPhysicalMicros ?? 0n) > 0n).toBe(true);
        expect(item.regimeTpSl.ok).toBe(true);
      }
      for (let i = 1; i < rankedWithV22.ranked.length; i += 1) {
        const prev = rankedWithV22.ranked[i - 1];
        const curr = rankedWithV22.ranked[i];
        expect(prev?.netReturnOnRiskPct ?? -Infinity).toBeGreaterThanOrEqual(curr?.netReturnOnRiskPct ?? Infinity);
      }

      const rankedWithoutV22 = rankViableStrategies({
        underlying: 'SPY',
        spot: 600,
        tradeDate: '2026-12-11',
        expiries,
        v22: null,
        nlvUsd: 10_000,
        availableFundsUsd: 8_500,
        maxRiskPctOfNlv: 0.15,
        gammaRegime: 'NEUTRAL',
        thesisFilter: 'ALL',
      });
      expect(rankedWithoutV22.ranked.length).toBeGreaterThan(0);
      for (const item of rankedWithoutV22.ranked) {
        expect(item.rankingBasis).toBe('STRUCTURAL_LIQUIDITY_FALLBACK');
        expect(item.evNetPhysicalMicros).toBeNull();
        expect(Number.isNaN(item.netReturnOnRiskPct)).toBe(true);
      }
    });
  });

  describe('portfolioStressMatrix, SpyBetaDeltaHedge & ThetaHarvestScanner', () => {
    for (const vec of fixture.portfolioStress) {
      it(`evaluatePortfolioStressMatrix / ${vec.id}`, () => {
        const raw = deepFreeze(structuredClone(vec.input));
        const res = evaluatePortfolioStressMatrix({
          spySpotShocksPct: raw.spySpotShocksPct,
          ivShocksPts: raw.ivShocksPts,
          mutedPositionIds: new Set(raw.mutedPositionIds),
          account: {
            cashBalanceMicros: BigInt(raw.account.cashBalanceMicros),
            maintenanceMarginReqMicros: BigInt(raw.account.maintenanceMarginReqMicros),
            allowLeaps: raw.account.allowLeaps,
          },
          positions: raw.positions,
        });
        assertParity(res, vec.expected, 1e-7);
      });
    }

    for (const vec of fixture.spyBetaHedge) {
      it(`computeSpyBetaDeltaHedge / ${vec.id}`, () => {
        const res = computeSpyBetaDeltaHedge(deepFreeze(structuredClone(vec.input)));
        assertParity(res, vec.expected);
      });
    }

    it('evaluateThetaHarvestScanner matches independent oracle across carry & harvest regimes', () => {
      const inputs: readonly ThetaHarvestComboInput[] = deepFreeze(
        fixture.thetaHarvest.input.map((item) => ({
          strategyId: item.strategyId,
          entryCreditPerUnitMicros: BigInt(item.entryCreditPerUnitMicros),
          currentCloseDebitPerUnitMicros: BigInt(item.currentCloseDebitPerUnitMicros),
          widthPerUnitMicros: BigInt(item.widthPerUnitMicros),
          openQty: item.openQty,
          multiplier: item.multiplier,
          entryDteDays: item.entryDteDays,
          remainingDteDays: item.remainingDteDays,
          netThetaDailyUsd: item.netThetaDailyUsd,
          estimatedExitFeesMicros: BigInt(item.estimatedExitFeesMicros),
        })),
      );
      const actual = evaluateThetaHarvestScanner(inputs);
      assertParity(actual, fixture.thetaHarvest.expected);
    });
  });
});
