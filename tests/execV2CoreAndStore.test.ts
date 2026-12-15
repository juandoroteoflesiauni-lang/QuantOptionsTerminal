import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  advanceMonotonicSkewedClock,
  type MonotonicSkewedClockState,
} from '../src/core/clockSkew.js';
import {
  advanceCobAttemptTracker,
  computeBrokerAccountSnapshot,
  computeClosedNetDebitPnlMicros,
  computeIbkrComboExecutionFees,
  computeIbkrLegExecutionFees,
  computeOptionLoanValueMicros,
  computeSyntheticNbbo,
  evaluateCalibratedCobMatch,
  evaluateEarlyAssignmentExDivRisk,
  evaluateStrictNaturalMatch,
  evaluateWhatIfRegTMargin,
  nextXoshiro128,
  projectComboNetDebitToLegFills,
  seedXoshiro128,
  type BrokerVenue,
  type CobRetryTrackerState,
  type ContractDescriptor,
  type ExchangeFeeProfile,
  type FeeBreakdownMicros,
  type SyntheticNbboLegInput,
  type Xoshiro128State,
} from '../src/core/execution/index.js';
import type { OpraQuoteQuality } from '../src/core/opraOptionIntegrity.js';
import type { FetchFn } from '../src/data/types.js';
import {
  ExecStoreV2,
  resolveExecV2SqlitePath,
} from '../src/server/execution/execStoreV2.js';
import {
  LivePricingService,
  createOptionsRestUnifiedSnapshotFetcher,
  type LivePricingRuntimePort,
} from '../src/server/execution/livePricingService.js';
import { MassiveKeyRouter } from '../src/server/massiveKeyPool.js';

type JsonScalar = number | 'NaN';

interface RawNbboLegJson {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly minTickMicros: number;
  readonly bidMicros: number | null;
  readonly askMicros: number | null;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly quoteQuality: OpraQuoteQuality;
  readonly tradeCount60s?: number | null;
  readonly quoteAgeMs?: number | null;
}

interface ExecV2CoreFixture {
  readonly meta: {
    readonly piece: string;
    readonly tolerance: number;
    readonly microsErrorTolerance: string;
  };
  readonly cobAndNbbo: {
    readonly xoshiroSeed: number;
    readonly xoshiroInitialState: Xoshiro128State;
    readonly xoshiroSequence: readonly {
      readonly stateIn: Xoshiro128State;
      readonly rawUint32: number;
      readonly u: number;
      readonly stateOut: Xoshiro128State;
    }[];
    readonly calibratedCobCases: readonly {
      readonly id: string;
      readonly legs: readonly RawNbboLegJson[];
      readonly limitNetDebitMicros: string;
      readonly remainingQty: number;
      readonly attemptCount: number;
      readonly prevMidMicros: string | null;
      readonly rngStateIn: Xoshiro128State;
      readonly expectedNbbo: {
        readonly ok: true;
        readonly pNatMicros: string;
        readonly pPassMicros: string;
        readonly pMidMicros: string;
        readonly wComboMicros: string;
        readonly wRel: number;
        readonly qAvail: number;
        readonly minLegTradeCount60s: JsonScalar;
      };
      readonly expectedMatch: {
        readonly filled: boolean;
        readonly pFill: number;
        readonly alpha: number;
        readonly adverseDrift: number;
        readonly alphaEff: number;
        readonly x0: JsonScalar;
        readonly drawU: number | null;
        readonly nextRngState: Xoshiro128State;
        readonly fillQty: number;
        readonly fillNetDebitMicros: string | null;
      };
    }[];
    readonly antiPingPongSequence: readonly {
      readonly id: string;
      readonly revision: number;
      readonly alphaEff: number;
      readonly expectedM: number;
      readonly expectedBestAlphaSeen: number;
    }[];
    readonly strictNaturalCases: readonly {
      readonly id: string;
      readonly legs: readonly RawNbboLegJson[];
      readonly limitNetDebitMicros: string;
      readonly remainingQty: number;
      readonly expected: {
        readonly filled: boolean;
        readonly thresholdNetDebitMicros: string;
        readonly fillQty: number;
        readonly fillNetDebitMicros: string | null;
      };
    }[];
    readonly nbboRejectCases: readonly {
      readonly id: string;
      readonly legs: readonly RawNbboLegJson[];
      readonly maxAgeMs?: number;
      readonly expected: {
        readonly ok: false;
        readonly reason: string;
      };
    }[];
  };
  readonly ibkrFees: readonly (
    | {
        readonly id: string;
        readonly kind: 'combo';
        readonly filledOrderQty: number;
        readonly legs: readonly {
          readonly symbol: string;
          readonly assetClass: 'US_OPTION' | 'US_EQUITY';
          readonly side: 'buy' | 'sell';
          readonly ratioQty: number;
          readonly multiplier: number;
          readonly fillPriceMicros: number;
          readonly isIndex?: boolean;
          readonly priorCumulativeQty?: number;
          readonly isModifiedRemainderAfterPartialFill?: boolean;
        }[];
        readonly tradeDate: string;
        readonly exchangeProfile: ExchangeFeeProfile;
        readonly expectedOrderFees: Readonly<Record<string, string | readonly string[]>>;
      }
    | {
        readonly id: string;
        readonly kind: 'leg';
        readonly input: {
          readonly symbol: string;
          readonly assetClass: 'US_OPTION' | 'US_EQUITY';
          readonly side: 'buy' | 'sell';
          readonly quantity: number;
          readonly multiplier: number;
          readonly fillPriceMicros: string;
          readonly tradeDate: string;
          readonly isIndex?: boolean;
          readonly isExerciseOrAssignment?: boolean;
          readonly priorCumulativeQty?: number;
        };
        readonly expected: Readonly<Record<string, string>>;
      }
  )[];
  readonly regTMargin: readonly {
    readonly id: string;
    readonly input: {
      readonly account: {
        readonly venue: BrokerVenue;
        readonly accountId: string;
        readonly asOfUtcMs: number;
        readonly cashBalanceMicros: string;
        readonly stockMarketValueMicros: string;
        readonly initialMarginReqMicros: string;
        readonly maintenanceMarginReqMicros: string;
        readonly openOrderReserveMicros: string;
        readonly allowLeaps: boolean;
        readonly shortOptionsMarketValueMicros?: string;
        readonly longOptionsMarketValueMicros?: string;
        readonly longOptionsMarketValueEntries: readonly {
          readonly marketValueMicros: string;
          readonly dteDays: number;
          readonly isStandard: boolean;
        }[];
      };
      readonly action: 'OPEN' | 'CLOSE' | 'REDUCE';
      readonly qty: number;
      readonly legs: readonly {
        readonly side: 'buy' | 'sell';
        readonly ratioQty: number;
        readonly descriptor: Omit<ContractDescriptor, 'strikeMicros' | 'minTickMicros'> & {
          readonly strikeMicros: string;
          readonly minTickMicros: string;
        };
      }[];
      readonly limitNetDebitMicros: string;
      readonly estimatedFeeMicros: string;
    };
    readonly expected:
      | {
          readonly ok: false;
          readonly rejectCode: string;
          readonly strategyKind: string;
        }
      | {
          readonly ok: boolean;
          readonly strategyKind: string;
          readonly preNlvMicros: string;
          readonly preElvMicros: string;
          readonly initMarginChangeMicros: string;
          readonly maintMarginChangeMicros: string;
          readonly cashBalanceAfterMicros: string;
          readonly equityWithLoanAfterMicros: string;
          readonly availableFundsAfterMicros: string;
          readonly excessLiquidityAfterMicros: string;
          readonly intradayMarginDeficitAfterMicros: string;
          readonly rejectCode: string | null;
        };
  }[];
  readonly earlyAssignment: readonly {
    readonly id: string;
    readonly input: {
      readonly spot: number;
      readonly strike: number;
      readonly timeToExpiryYears: number;
      readonly dividendAmount: number;
      readonly riskFreeRate: number;
      readonly volatility: number;
      readonly putAsk: number | null;
      readonly putMidOrModel: number | null;
    };
    readonly expected: {
      readonly status: 'SAFE' | 'WARN' | 'CRITICAL_ASSIGNMENT_RISK' | 'UNAVAILABLE';
      readonly preFilterTriggered: boolean;
      readonly putReferencePrice: JsonScalar;
      readonly strikeCarryCost: JsonScalar;
      readonly holdComparisonValue: JsonScalar;
      readonly dividendNetAdvantage: JsonScalar;
      readonly crrTheoreticalPrice: JsonScalar;
      readonly crrExtrinsicBeforeDiv: JsonScalar;
      readonly crrConfirmsEarlyExercise: boolean;
    };
  }[];
}

const fixturePath = join(process.cwd(), 'fixtures', 'exec_v2_core_reference.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as ExecV2CoreFixture;
const TOL = fixture.meta.tolerance;

function toNbboLeg(raw: RawNbboLegJson): SyntheticNbboLegInput {
  return {
    symbol: raw.symbol,
    side: raw.side,
    ratioQty: raw.ratioQty,
    minTickMicros: BigInt(raw.minTickMicros),
    bidMicros: raw.bidMicros === null ? null : BigInt(raw.bidMicros),
    askMicros: raw.askMicros === null ? null : BigInt(raw.askMicros),
    bidSize: raw.bidSize,
    askSize: raw.askSize,
    quoteQuality: raw.quoteQuality,
    ...(raw.tradeCount60s !== undefined ? { tradeCount60s: raw.tradeCount60s } : {}),
    ...(raw.quoteAgeMs !== undefined ? { quoteAgeMs: raw.quoteAgeMs } : {}),
  };
}

function expectFloatOrNaN(actual: number, expected: JsonScalar, label: string): void {
  if (expected === 'NaN') {
    expect(Number.isNaN(actual), `${label}: expected NaN, got ${String(actual)}`).toBe(true);
    return;
  }
  expect(Number.isFinite(actual), `${label}: expected finite, got ${String(actual)}`).toBe(true);
  expect(Math.abs(actual - expected), `${label}: diff=${String(Math.abs(actual - expected))}`).toBeLessThanOrEqual(TOL);
}

describe('EXEC-V2-P1 Pure Core — Synthetic NBBO, CALIBRATED_COB, and STRICT_NATURAL parity', () => {
  it('matches Python xoshiro128**, calibrated COB table (99/98.2/95.5/87.6%), anti-ping-pong m, and ONE_SIDED_ZERO_BID IC close', () => {
    const { xoshiroSeed, xoshiroInitialState, xoshiroSequence, calibratedCobCases, antiPingPongSequence, strictNaturalCases, nbboRejectCases } =
      fixture.cobAndNbbo;

    const seeded = seedXoshiro128(xoshiroSeed);
    expect(seeded).toEqual(xoshiroInitialState);
    let rngCursor: Xoshiro128State = seeded;
    for (const step of xoshiroSequence) {
      expect(rngCursor).toEqual(step.stateIn);
      const res = nextXoshiro128(rngCursor);
      expect(res.rawUint32).toBe(step.rawUint32);
      expect(Math.abs(res.u - step.u)).toBeLessThanOrEqual(TOL);
      expect(res.nextState).toEqual(step.stateOut);
      rngCursor = res.nextState;
    }

    for (const c of calibratedCobCases) {
      const frozenLegs = Object.freeze(c.legs.map((l) => Object.freeze(toNbboLeg(l))));
      const nbbo = computeSyntheticNbbo(frozenLegs);
      expect(nbbo.ok, c.id).toBe(true);
      if (!nbbo.ok) continue;

      expect(nbbo.pNatMicros, `${c.id}.pNat`).toBe(BigInt(c.expectedNbbo.pNatMicros));
      expect(nbbo.pPassMicros, `${c.id}.pPass`).toBe(BigInt(c.expectedNbbo.pPassMicros));
      expect(nbbo.pMidMicros, `${c.id}.pMid`).toBe(BigInt(c.expectedNbbo.pMidMicros));
      expect(nbbo.wComboMicros, `${c.id}.wCombo`).toBe(BigInt(c.expectedNbbo.wComboMicros));
      expect(Math.abs(nbbo.wRel - c.expectedNbbo.wRel), `${c.id}.wRel`).toBeLessThanOrEqual(TOL);
      expect(nbbo.qAvail, `${c.id}.qAvail`).toBe(c.expectedNbbo.qAvail);
      expectFloatOrNaN(nbbo.minLegTradeCount60s, c.expectedNbbo.minLegTradeCount60s, `${c.id}.nu60`);

      const prevTracker: CobRetryTrackerState | null =
        c.attemptCount > 1
          ? {
              orderId: c.id,
              revision: 1,
              attemptCount: c.attemptCount - 1,
              bestAlphaEffSeen: 0.96,
            }
          : null;

      const match = evaluateCalibratedCobMatch({
        orderId: c.id,
        revision: 1,
        remainingQty: c.remainingQty,
        limitNetDebitMicros: BigInt(c.limitNetDebitMicros),
        nbbo,
        prevMidMicros: c.prevMidMicros === null ? null : BigInt(c.prevMidMicros),
        prevAttemptState: prevTracker,
        rngState: c.rngStateIn,
      });

      expect(match.ok, c.id).toBe(true);
      expect(match.filled, `${c.id}.filled`).toBe(c.expectedMatch.filled);
      expect(Math.abs(match.pFill - c.expectedMatch.pFill), `${c.id}.pFill`).toBeLessThanOrEqual(TOL);
      expect(Math.abs(match.alpha - c.expectedMatch.alpha), `${c.id}.alpha`).toBeLessThanOrEqual(TOL);
      expect(Math.abs(match.adverseDrift - c.expectedMatch.adverseDrift), `${c.id}.adverseDrift`).toBeLessThanOrEqual(TOL);
      expect(Math.abs(match.alphaEff - c.expectedMatch.alphaEff), `${c.id}.alphaEff`).toBeLessThanOrEqual(TOL);
      expectFloatOrNaN(match.x0, c.expectedMatch.x0, `${c.id}.x0`);
      expect(match.nextRngState, `${c.id}.rngState`).toEqual(c.expectedMatch.nextRngState);
      expect(match.fillQty, `${c.id}.fillQty`).toBe(c.expectedMatch.fillQty);
      expect(match.fillNetDebitMicros, `${c.id}.fillPrice`).toBe(
        c.expectedMatch.fillNetDebitMicros === null ? null : BigInt(c.expectedMatch.fillNetDebitMicros),
      );

      if (match.filled && match.fillNetDebitMicros !== null) {
        const net = match.legFills.reduce(
          (acc, lf) => acc + (lf.side === 'buy' ? 1n : -1n) * BigInt(lf.ratioQty) * lf.fillPriceMicros,
          0n,
        );
        expect(net, `${c.id}.legFillsSum`).toBe(match.fillNetDebitMicros);
        const isIntraNbbo =
          match.fillNetDebitMicros >= nbbo.pPassMicros && match.fillNetDebitMicros <= nbbo.pNatMicros;
        for (const [idx, lf] of match.legFills.entries()) {
          expect(lf.fillPriceMicros >= 0n).toBe(true);
          expect(lf.fillPriceMicros % lf.minTickMicros).toBe(0n);
          const qLeg = nbbo.legs[idx];
          if (isIntraNbbo && qLeg !== undefined) {
            expect(
              lf.fillPriceMicros >= qLeg.bidMicros && lf.fillPriceMicros <= qLeg.askMicros,
              `${c.id}.leg[${String(idx)}] intra-NBBO bounds`,
            ).toBe(true);
          }
        }
      }
    }

    // Verify 4 characteristic fill rate levels (~99.0% / ~98.2% / ~95.5% / ~87.6%) + IC midpoint fill
    const cobMap = new Map(calibratedCobCases.map((c) => [c.id, c.expectedMatch.pFill]));
    expect(cobMap.get('cob_01_spy_2l_liquid_natural')).toBeGreaterThan(0.988);
    expect(cobMap.get('cob_03_spy_2l_mod_natural')).toBeCloseTo(0.982, 2);
    expect(cobMap.get('cob_04_spy_4l_natural')).toBeCloseTo(0.952, 2);
    expect(cobMap.get('cob_05_orcl_4l_wide_natural')).toBeCloseTo(0.879, 2);

    // Explicit odd-spread Iron Condor intra-NBBO midpoint projection test (strict bp_i <= p_i <= ap_i)
    const asymIcNbbo = computeSyntheticNbbo([
      { symbol: 'O:SPY261218P00580000', side: 'buy', ratioQty: 1, minTickMicros: 10_000n, bidMicros: 1_000_000n, askMicros: 1_030_000n, bidSize: 10, askSize: 10, quoteQuality: 'VALID_TWO_SIDED', tradeCount60s: 5 },
      { symbol: 'O:SPY261218P00585000', side: 'sell', ratioQty: 1, minTickMicros: 10_000n, bidMicros: 1_400_000n, askMicros: 1_450_000n, bidSize: 10, askSize: 10, quoteQuality: 'VALID_TWO_SIDED', tradeCount60s: 5 },
      { symbol: 'O:SPY261218C00615000', side: 'sell', ratioQty: 1, minTickMicros: 10_000n, bidMicros: 1_300_000n, askMicros: 1_350_000n, bidSize: 10, askSize: 10, quoteQuality: 'VALID_TWO_SIDED', tradeCount60s: 5 },
      { symbol: 'O:SPY261218C00620000', side: 'buy', ratioQty: 1, minTickMicros: 10_000n, bidMicros: 800_000n, askMicros: 830_000n, bidSize: 10, askSize: 10, quoteQuality: 'VALID_TWO_SIDED', tradeCount60s: 5 },
    ]);
    expect(asymIcNbbo.ok).toBe(true);
    if (asymIcNbbo.ok) {
      const midFills = projectComboNetDebitToLegFills(asymIcNbbo.legs, asymIcNbbo.pMidMicros);
      expect(midFills).not.toBeNull();
      const midSum = (midFills ?? []).reduce(
        (acc, lf) => acc + (lf.side === 'buy' ? 1n : -1n) * BigInt(lf.ratioQty) * lf.fillPriceMicros,
        0n,
      );
      expect(midSum).toBe(asymIcNbbo.pMidMicros);
      for (const [idx, lf] of (midFills ?? []).entries()) {
        const leg = asymIcNbbo.legs[idx];
        expect(leg !== undefined && lf.fillPriceMicros >= leg.bidMicros && lf.fillPriceMicros <= leg.askMicros).toBe(true);
      }
    }

    // Anti-ping-pong sequence
    let ppState: CobRetryTrackerState | null = null;
    for (const step of antiPingPongSequence) {
      ppState = advanceCobAttemptTracker(ppState, 'ord-pp-1', step.revision, step.alphaEff);
      expect(ppState, step.id).not.toBeNull();
      expect(ppState?.attemptCount, step.id).toBe(step.expectedM);
      expect(Math.abs((ppState?.bestAlphaEffSeen ?? NaN) - step.expectedBestAlphaSeen)).toBeLessThanOrEqual(TOL);
    }

    // STRICT_NATURAL
    for (const sc of strictNaturalCases) {
      const nbbo = computeSyntheticNbbo(sc.legs.map(toNbboLeg));
      expect(nbbo.ok, sc.id).toBe(true);
      const res = evaluateStrictNaturalMatch({
        remainingQty: sc.remainingQty,
        limitNetDebitMicros: BigInt(sc.limitNetDebitMicros),
        nbbo,
      });
      expect(res.ok, sc.id).toBe(true);
      expect(res.filled, sc.id).toBe(sc.expected.filled);
      expect(res.thresholdNetDebitMicros, sc.id).toBe(BigInt(sc.expected.thresholdNetDebitMicros));
      expect(res.fillQty, sc.id).toBe(sc.expected.fillQty);
      expect(res.fillNetDebitMicros, sc.id).toBe(
        sc.expected.fillNetDebitMicros === null ? null : BigInt(sc.expected.fillNetDebitMicros),
      );
      if (res.filled && res.fillNetDebitMicros !== null) {
        const net = res.legFills.reduce(
          (acc, lf) => acc + (lf.side === 'buy' ? 1n : -1n) * BigInt(lf.ratioQty) * lf.fillPriceMicros,
          0n,
        );
        expect(net).toBe(res.fillNetDebitMicros);
      }
    }

    // Rejections (LOCKED, CROSSED, NO_QUOTE, STALE) + missing nu_60 without silent fallback
    for (const r of nbboRejectCases) {
      const nbbo = computeSyntheticNbbo(
        r.legs.map(toNbboLeg),
        r.maxAgeMs !== undefined ? { maxQuoteAgeMs: r.maxAgeMs } : {},
      );
      expect(nbbo.ok, r.id).toBe(false);
      if (!nbbo.ok) {
        expect(nbbo.reason, r.id).toBe(r.expected.reason);
      }
    }

    const baseLegs = (calibratedCobCases[0]?.legs ?? []).map((l) => toNbboLeg({ ...l, tradeCount60s: null }));
    const missingNuNbbo = computeSyntheticNbbo(baseLegs);
    expect(missingNuNbbo.ok).toBe(true);
    if (missingNuNbbo.ok) {
      expect(Number.isNaN(missingNuNbbo.minLegTradeCount60s)).toBe(true);
      const rejectNu = evaluateCalibratedCobMatch({
        orderId: 'ord-no-nu',
        revision: 1,
        remainingQty: 1,
        limitNetDebitMicros: missingNuNbbo.pNatMicros,
        nbbo: missingNuNbbo,
        rngState: xoshiroInitialState,
      });
      expect(rejectNu.ok).toBe(false);
      expect(rejectNu.reason).toBe('INVALID_ACTIVITY_NU60');
      expect(Number.isNaN(rejectNu.pFill)).toBe(true);
    }

    // Unequal 1x2 nickel-tick ratio projection exact 0n residual check
    const ratioNbbo = computeSyntheticNbbo([
      {
        symbol: 'O:SPX261218C06000000',
        side: 'buy',
        ratioQty: 1,
        minTickMicros: 50_000n,
        bidMicros: 10_000_000n,
        askMicros: 10_200_000n,
        bidSize: 10,
        askSize: 10,
        quoteQuality: 'VALID_TWO_SIDED',
        tradeCount60s: 5,
      },
      {
        symbol: 'O:SPX261218C06050000',
        side: 'sell',
        ratioQty: 2,
        minTickMicros: 50_000n,
        bidMicros: 4_500_000n,
        askMicros: 4_650_000n,
        bidSize: 20,
        askSize: 20,
        quoteQuality: 'VALID_TWO_SIDED',
        tradeCount60s: 5,
      },
    ]);
    expect(ratioNbbo.ok).toBe(true);
    if (ratioNbbo.ok) {
      const targetNet = 1_100_000n;
      const projected = projectComboNetDebitToLegFills(ratioNbbo.legs, targetNet, 50_000n);
      expect(projected).not.toBeNull();
      const sum = (projected ?? []).reduce(
        (acc, lf) => acc + (lf.side === 'buy' ? 1n : -1n) * BigInt(lf.ratioQty) * lf.fillPriceMicros,
        0n,
      );
      expect(sum).toBe(targetNet);
      for (const lf of projected ?? []) {
        expect(lf.fillPriceMicros >= 0n).toBe(true);
        expect(lf.fillPriceMicros % lf.minTickMicros).toBe(0n);
      }
      // Nickel-tick lattice gcd(1*50_000, 2*50_000)=50_000 rejects $0.01 fill under single-leg ticks
      expect(projectComboNetDebitToLegFills(ratioNbbo.legs, 1_110_000n, 50_000n)).toBeNull();
    }
  });
});

describe('EXEC-V2-P1 Pure Core — IBKR Pro Tiered Fees & Calendar Holidays (0n exact)', () => {
  it('matches all 14 IBKR fee vectors including Dec 2026 holiday, Jan 2027 reversion, modified remainder re-floor, and SPY 694 assignment SEC 31 = $1.43', () => {
    const compareFee = (actual: FeeBreakdownMicros, expected: Readonly<Record<string, string | readonly string[]>>, id: string): void => {
      const keys = [
        'commissionBaseMicros',
        'exchangeFeeMicros',
        'occFeeMicros',
        'orfFeeMicros',
        'catFeeMicros',
        'tafFeeMicros',
        'sec31FeeMicros',
        'regulatoryFeeMicros',
        'totalFeeMicros',
      ] as const;
      for (const k of keys) {
        expect(actual[k], `${id}.${k}`).toBe(BigInt(String(expected[k])));
      }
      if (expected['appliedPerLegMinFloorMicros'] !== undefined) {
        expect(actual.appliedPerLegMinFloorMicros, `${id}.floors`).toEqual(
          (expected['appliedPerLegMinFloorMicros'] as readonly string[]).map((s) => BigInt(s)),
        );
      }
      expect(actual.totalFeeMicros).toBe(
        actual.commissionBaseMicros + actual.exchangeFeeMicros + actual.regulatoryFeeMicros,
      );
    };

    for (const c of fixture.ibkrFees) {
      if (c.kind === 'combo') {
        const res = computeIbkrComboExecutionFees({
          filledOrderQty: c.filledOrderQty,
          legs: c.legs.map((l) => ({
            ...l,
            fillPriceMicros: BigInt(l.fillPriceMicros),
          })),
          tradeDate: c.tradeDate,
          exchangeProfile: c.exchangeProfile,
        });
        compareFee(res.orderFees, c.expectedOrderFees, c.id);
      } else {
        const res = computeIbkrLegExecutionFees({
          ...c.input,
          fillPriceMicros: BigInt(c.input.fillPriceMicros),
        });
        compareFee(res, c.expected, c.id);
      }
    }

    // NetDebit P&L convention identity: open credit -$1.50 (-1_500_000n), close debit +$0.40 (+400_000n), 2x100, fees $5.20
    expect(computeClosedNetDebitPnlMicros(-1_500_000n, 400_000n, 100, 2, 5_200_000n)).toBe(214_800_000n);
  });
});

describe('EXEC-V2-P1 Pure Core — Reg-T & FINRA 4210 Intraday Margin (0n exact)', () => {
  it('matches all 18 Reg-T vectors including CLOSE leg inversion, NLV vs ELV split, zero double-count, Iron Condor 1-sided max, American Calendar/Diagonal, LEAPS 25%, and IMD', () => {
    for (const c of fixture.regTMargin) {
      const account = {
        venue: c.input.account.venue,
        accountId: c.input.account.accountId,
        asOfUtcMs: c.input.account.asOfUtcMs,
        cashBalanceMicros: BigInt(c.input.account.cashBalanceMicros),
        stockMarketValueMicros: BigInt(c.input.account.stockMarketValueMicros),
        initialMarginReqMicros: BigInt(c.input.account.initialMarginReqMicros),
        maintenanceMarginReqMicros: BigInt(c.input.account.maintenanceMarginReqMicros),
        openOrderReserveMicros: BigInt(c.input.account.openOrderReserveMicros),
        allowLeaps: c.input.account.allowLeaps,
        ...(c.input.account.shortOptionsMarketValueMicros !== undefined
          ? { shortOptionsMarketValueMicros: BigInt(c.input.account.shortOptionsMarketValueMicros) }
          : {}),
        ...(c.input.account.longOptionsMarketValueMicros !== undefined
          ? { longOptionsMarketValueMicros: BigInt(c.input.account.longOptionsMarketValueMicros) }
          : {}),
        longOptionsMarketValueEntries: c.input.account.longOptionsMarketValueEntries.map((e) => ({
          ...e,
          marketValueMicros: BigInt(e.marketValueMicros),
        })),
      };
      const accountSnap = computeBrokerAccountSnapshot(account);

      const preview = evaluateWhatIfRegTMargin({
        account,
        action: c.input.action,
        qty: c.input.qty,
        legs: c.input.legs.map((l) => ({
          side: l.side,
          ratioQty: l.ratioQty,
          descriptor: {
            ...l.descriptor,
            strikeMicros: BigInt(l.descriptor.strikeMicros),
            minTickMicros: BigInt(l.descriptor.minTickMicros),
          },
        })),
        limitNetDebitMicros: BigInt(c.input.limitNetDebitMicros),
        estimatedFeeMicros: BigInt(c.input.estimatedFeeMicros),
      });

      expect(preview.ok, c.id).toBe(c.expected.ok);
      expect(preview.strategyKind, c.id).toBe(c.expected.strategyKind);
      if ('preElvMicros' in c.expected) {
        expect(accountSnap.netLiquidationMicros, `${c.id}.preNlv`).toBe(BigInt(c.expected.preNlvMicros));
        expect(accountSnap.equityWithLoanMicros, `${c.id}.preElv`).toBe(BigInt(c.expected.preElvMicros));
        expect(preview.initMarginChangeMicros, `${c.id}.initChange`).toBe(BigInt(c.expected.initMarginChangeMicros));
        expect(preview.maintMarginChangeMicros, `${c.id}.maintChange`).toBe(BigInt(c.expected.maintMarginChangeMicros));
        expect(preview.cashBalanceAfterMicros, `${c.id}.cashAfter`).toBe(BigInt(c.expected.cashBalanceAfterMicros));
        expect(preview.equityWithLoanAfterMicros, `${c.id}.elvAfter`).toBe(BigInt(c.expected.equityWithLoanAfterMicros));
        expect(preview.availableFundsAfterMicros, `${c.id}.availAfter`).toBe(BigInt(c.expected.availableFundsAfterMicros));
        expect(preview.excessLiquidityAfterMicros, `${c.id}.excessAfter`).toBe(BigInt(c.expected.excessLiquidityAfterMicros));
        expect(preview.intradayMarginDeficitAfterMicros, `${c.id}.imdAfter`).toBe(BigInt(c.expected.intradayMarginDeficitAfterMicros));
        expect(preview.rejectCode ?? null, `${c.id}.rejectCode`).toBe(c.expected.rejectCode);
      } else {
        expect(preview.rejectCode, `${c.id}.rejectCode`).toBe(c.expected.rejectCode);
      }
    }

    // Options <= 270 DTE yield 0n even when allowLeaps=true
    expect(computeOptionLoanValueMicros([{ marketValueMicros: 4_000_000_000n, dteDays: 270, isStandard: true }], true)).toBe(0n);
    expect(computeOptionLoanValueMicros([{ marketValueMicros: 4_000_000_000n, dteDays: 271, isStandard: true }], false)).toBe(0n);
    expect(computeOptionLoanValueMicros([{ marketValueMicros: 4_000_000_000n, dteDays: 271, isStandard: true }], true)).toBe(1_000_000_000n);
  });
});

describe('EXEC-V2-P1 Pure Core — T-1 Ex-Div Early Assignment & CRR Cross-Check', () => {
  it('matches Python discrete CRR lattice within 1e-9 across SPY K=670 SAFE (ext~0.8187) vs K=660/650 CRITICAL (ext=0)', () => {
    for (const c of fixture.earlyAssignment) {
      const res = evaluateEarlyAssignmentExDivRisk(c.input);
      expect(res.status, c.id).toBe(c.expected.status);
      expect(res.preFilterTriggered, `${c.id}.preFilter`).toBe(c.expected.preFilterTriggered);
      expect(res.crrConfirmsEarlyExercise, `${c.id}.crrConfirm`).toBe(c.expected.crrConfirmsEarlyExercise);
      expectFloatOrNaN(res.putReferencePrice, c.expected.putReferencePrice, `${c.id}.putRef`);
      expectFloatOrNaN(res.strikeCarryCost, c.expected.strikeCarryCost, `${c.id}.carry`);
      expectFloatOrNaN(res.holdComparisonValue, c.expected.holdComparisonValue, `${c.id}.holdVal`);
      expectFloatOrNaN(res.dividendNetAdvantage, c.expected.dividendNetAdvantage, `${c.id}.adv`);
      expectFloatOrNaN(res.crrTheoreticalPrice, c.expected.crrTheoreticalPrice, `${c.id}.crrPrice`);
      expectFloatOrNaN(res.crrExtrinsicBeforeDiv, c.expected.crrExtrinsicBeforeDiv, `${c.id}.crrExt`);
    }
  });
});

describe('EXEC-V2-P1 Server — ExecStoreV2 (SQLite STRICT/WAL/BigInt) and LivePricingService', () => {
  it('executes transactional CRUD across orders, fills, US_OPTION lots, and physical US_EQUITY assignment with exact BigInt Micros', () => {
    expect(resolveExecV2SqlitePath({ VITEST: 'true' })).toBe(':memory:');
    expect(resolveExecV2SqlitePath({})).toBe('data/execution/qot_exec_v2.sqlite');

    const tempDir = mkdtempSync(join(tmpdir(), 'qot-exec-v2-store-'));
    const dbFile = join(tempDir, 'exec_v2_test.sqlite');
    const store = new ExecStoreV2(dbFile);

    try {
      const now = 1_797_000_000_000;
      store.upsertAccount({
        accountId: 'ibkr-sim-1',
        venue: 'LOCAL_SIM',
        cashBalanceMicros: 9_223_372_036_854_775n, // Tests exact > 2^53 Float64 precision via readBigInts
        initialMarginReqMicros: 0n,
        maintenanceMarginReqMicros: 0n,
        openOrderReserveMicros: 0n,
        updatedAtUtcMs: now,
      });
      const acct = store.getAccount('ibkr-sim-1');
      expect(acct?.cashBalanceMicros).toBe(9_223_372_036_854_775n);

      store.upsertStrategy({
        strategyId: 'strat-spy-put',
        venue: 'LOCAL_SIM',
        strategyType: 'SHORT_PUT_ASSIGN_TEST',
        underlying: 'SPY',
        multiplier: 100,
        openQty: 1,
        openNetDebitMicros: -520_000n,
        realizedPnlMicros: 0n,
        status: 'OPEN',
        legs: [
          {
            symbol: 'O:SPY261218P00694000',
            side: 'sell',
            ratioQty: 1,
            assetClass: 'US_OPTION',
            positionIntent: 'sell_to_open',
          },
        ],
        openedAtUtcMs: now,
        updatedAtUtcMs: now,
      });

      const ord = store.createOrder({
        orderId: 'ord-v2-1',
        clientOrderId: 'qot_v2_1',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-spy-put',
        action: 'OPEN',
        underlying: 'SPY',
        qty: 1,
        limitNetDebitMicros: -500_000n,
        timeInForce: 'GTC',
        ocaGroupId: 'oca-grp-1',
        routingPolicy: {
          matchingPolicy: 'CALIBRATED_COB',
          algorithm: 'DIRECT_COB',
          exchangeProfile: 'PRO_RATA_NEUTRAL',
          comboTickMicros: 10_000n,
        },
        legs: [
          {
            symbol: 'O:SPY261218P00694000',
            side: 'sell',
            ratioQty: 1,
            assetClass: 'US_OPTION',
            positionIntent: 'sell_to_open',
          },
        ],
        submittedAtUtcMs: now,
      });
      expect(ord.state).toBe('PENDING_NEW');
      expect(ord.routingPolicy.comboTickMicros).toBe(10_000n);
      expect(store.listOpenOrders('LOCAL_SIM')).toHaveLength(1);

      store.replaceOrder('ord-v2-1', {
        limitNetDebitMicros: -520_000n,
        state: 'WORKING',
        cobAttempts: 1,
        cobBestAlpha: 0.72,
        updatedAtUtcMs: now + 500,
      });
      expect(store.getOrderByClientOrderId('qot_v2_1')?.revision).toBe(2);

      const fee: FeeBreakdownMicros = {
        commissionBaseMicros: 1_000_000n,
        exchangeFeeMicros: 0n,
        occFeeMicros: 0n,
        orfFeeMicros: 15_000n,
        catFeeMicros: 300n,
        tafFeeMicros: 0n,
        sec31FeeMicros: 10_000n,
        regulatoryFeeMicros: 25_300n,
        totalFeeMicros: 1_025_300n,
      };

      const fill = store.recordFillAndApplyLots({
        executionId: 'exec-v2-1',
        orderId: 'ord-v2-1',
        filledQty: 1,
        fillNetDebitMicros: -520_000n,
        fees: fee,
        legFills: [
          {
            symbol: 'O:SPY261218P00694000',
            side: 'sell',
            ratioQty: 1,
            filledQty: 1,
            fillPriceMicros: 520_000n,
            feeBreakdown: fee,
          },
        ],
        occurredAtUtcMs: now + 1_000,
        upsertLots: [
          {
            lotId: 'lot-opt-1',
            venue: 'LOCAL_SIM',
            assetClass: 'US_OPTION',
            symbol: 'O:SPY261218P00694000',
            underlying: 'SPY',
            signedQty: -1n,
            multiplier: 100,
            avgNetDebitPerUnitMicros: -520_000n,
            totalCostMicros: -52_000_000n,
            feesPaidMicros: fee.totalFeeMicros,
            expiration: '2026-12-18',
            optionType: 'P',
            strikeMicros: 694_000_000n,
            exerciseStyle: 'AMERICAN',
            isStandard: true,
            strategyId: 'strat-spy-put',
            openedAtUtcMs: now + 1_000,
          },
        ],
      });
      expect(fill.filledQty).toBe(1);
      expect(store.getOrder('ord-v2-1')?.state).toBe('FILLED');
      expect(store.listOpenOrders('LOCAL_SIM')).toHaveLength(0);
      expect(store.listFillsByOrder('ord-v2-1')).toHaveLength(1);
      expect(store.listOrderEvents('ord-v2-1').length).toBeGreaterThanOrEqual(3);

      // Assign the short 694 put -> marks US_OPTION lot ASSIGNED and creates +100 SPY US_EQUITY lot
      const assigned = store.assignOptionLotToEquity({
        optionLotId: 'lot-opt-1',
        nextOptionStatus: 'ASSIGNED',
        equityLotId: 'lot-eq-spy-1',
        equitySignedQty: 100n,
        strikeMicros: 694_000_000n,
        equityFeesMicros: 1_430_000n,
        occurredAtUtcMs: now + 86_400_000,
      });
      expect(assigned.optionLot.status).toBe('ASSIGNED');
      expect(assigned.optionLot.signedQty).toBe(0n);
      expect(assigned.equityLot.assetClass).toBe('US_EQUITY');
      expect(assigned.equityLot.symbol).toBe('SPY');
      expect(assigned.equityLot.signedQty).toBe(100n);
      expect(assigned.equityLot.avgNetDebitPerUnitMicros).toBe(694_000_000n);
      expect(assigned.equityLot.totalCostMicros).toBe(69_400_000_000n);
      expect(assigned.equityLot.feesPaidMicros).toBe(1_430_000n);

      expect(store.listPositionLots({ assetClass: 'US_EQUITY', status: 'OPEN' })).toHaveLength(1);
      expect(store.listPositionLots({ assetClass: 'US_OPTION', status: 'ASSIGNED' })).toHaveLength(1);

      // Verify rollback guard does not mask original business exception
      expect(() =>
        store.transaction(() => {
          throw new Error('ORIGINAL_TX_ERROR');
        }),
      ).toThrow('ORIGINAL_TX_ERROR');
    } finally {
      store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses O(1) WS quotes with clockSkew compensation first, then falls back in 1 OPTIONS_REST /v3/snapshot call preserving bidSize/askSize/ONE_SIDED_ZERO_BID', async () => {
    const tTrueProviderMs = 1_797_000_000_500;
    // Simulate Windows clock 400ms behind provider (+400ms skew offset)
    const localWallMs = tTrueProviderMs - 400;
    let clockState: MonotonicSkewedClockState | undefined = advanceMonotonicSkewedClock(
      undefined,
      1_000_000_000n,
      localWallMs,
      [400],
    );

    const fetchCalls: string[] = [];
    const mockFetch: FetchFn = (url: string) => {
      fetchCalls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [
            {
              ticker: 'SPY',
              type: 'stocks',
              market_status: 'open',
              session: { price: 598.25, open: 595, high: 599, low: 594, close: 598, volume: 1000000 },
              last_trade: { price: 598.25, size: 100, sip_timestamp: tTrueProviderMs * 1_000_000 },
            },
            {
              ticker: 'O:SPY261218P00560000',
              type: 'options',
              market_status: 'open',
              details: { contract_type: 'put', exercise_style: 'american', expiration_date: '2026-12-18', shares_per_contract: 100, strike_price: 560 },
              session: {},
              last_quote: { bid: 0, ask: 0.04, bid_size: 0, ask_size: 35, last_updated: (tTrueProviderMs - 200) * 1_000_000 },
            },
          ],
        }),
      });
    };

    const keyRouter = new MassiveKeyRouter({
      env: {
        MASSIVE_API_KEY: 'test-options-rest-key',
        MASSIVE_KEY_2: 'test-stocks-rest-key',
      },
      fileValues: new Map<string, string>(),
    });
    const domainFetch = keyRouter.createDomainFetchFn('OPTIONS_REST', mockFetch);
    const stocksDomainFetch = keyRouter.createDomainFetchFn('STOCKS_REST', mockFetch);
    const fetcher = createOptionsRestUnifiedSnapshotFetcher({
      fetchFn: domainFetch,
      stocksFetchFn: stocksDomainFetch,
    });

    let wsLeg2Present = true;
    const port: LivePricingRuntimePort = {
      getLiveOptionQuoteSnapshot: (sym) => {
        if (sym === 'O:SPY261218P00570000') {
          return {
            symbol: sym,
            underlying: 'SPY',
            time: Math.floor(tTrueProviderMs / 1_000),
            bid: 0.45,
            ask: 0.49,
            mid: 0.47,
            last: 0.47,
            size: 10,
            bidSize: 15,
            askSize: 18,
            quoteTimestampMs: tTrueProviderMs - 100,
            quoteSeq: 42,
            tradeTimestampMs: tTrueProviderMs - 1_000,
            tradeVolume: 500,
            tradeCount: 12,
            quoteQuality: 'VALID_TWO_SIDED',
          };
        }
        if (sym === 'O:SPY261218P00560000' && wsLeg2Present) {
          return {
            symbol: sym,
            underlying: 'SPY',
            time: Math.floor(tTrueProviderMs / 1_000),
            bid: 0,
            ask: 0.04,
            mid: null,
            last: null,
            size: null,
            bidSize: 0,
            askSize: 35,
            quoteTimestampMs: tTrueProviderMs - 200,
            quoteSeq: 11,
            quoteQuality: 'ONE_SIDED_ZERO_BID',
          };
        }
        return undefined;
      },
      getLiveUnderlyingQuote: (sym) => ({
        symbol: sym,
        price: 598.25,
        asOfUtcMs: tTrueProviderMs - 50,
      }),
      fetchOptionsUnifiedSnapshot: fetcher,
      nowWallMs: () => localWallMs + 1,
      hrtimeNs: () => 1_001_000_000n,
      getClockSkewState: () => clockState,
    };

    const pricing = new LivePricingService(port, { maxQuoteAgeMs: 15_000 });
    const legs = [
      { symbol: 'SPY261218P00570000', side: 'buy' as const, ratioQty: 1, minTickMicros: 10_000n, tradeCount60s: 12 },
      { symbol: 'O:SPY261218P00560000', side: 'sell' as const, ratioQty: 1, minTickMicros: 10_000n, tradeCount60s: 4 },
    ];

    // Path 1: Both WS legs + underlying fresh -> 0 REST calls, age compensated accurately
    const wsOnly = await pricing.priceCombo('SPY', legs);
    expect(wsOnly.restFallbackTriggered).toBe(false);
    expect(fetchCalls).toHaveLength(0);
    expect(wsOnly.underlyingPriceMicros).toBe(598_250_000n);
    expect(wsOnly.legs[0]?.quoteAgeMs).toBe(101);
    expect(wsOnly.legs[0]?.quoteSeq).toBe(42);
    expect(wsOnly.legs[0]?.tradeVolume).toBe(500);
    expect(wsOnly.legs[0]?.tradeCount).toBe(12);
    expect(wsOnly.legs[1]?.quoteQuality).toBe('ONE_SIDED_ZERO_BID');
    expect(wsOnly.legs[1]?.bidSize).toBe(0);
    expect(wsOnly.legs[1]?.askSize).toBe(35);
    expect(wsOnly.nbbo.ok).toBe(true);
    if (wsOnly.nbbo.ok) {
      expect(wsOnly.nbbo.pNatMicros).toBe(490_000n);
      expect(wsOnly.nbbo.pPassMicros).toBe(410_000n);
      expect(wsOnly.nbbo.qAvail).toBe(18);
    }

    // Path 2: One leg missing in WS -> 1 single GET /v3/snapshot?ticker.any_of=SPY,O:... via OPTIONS_REST
    wsLeg2Present = false;
    clockState = undefined;
    const withFallback = await pricing.priceCombo('SPY', legs);
    expect(withFallback.restFallbackTriggered).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    const reqUrl = new URL(fetchCalls[0] ?? 'http://invalid');
    expect(reqUrl.pathname).toBe('/v3/snapshot');
    expect(reqUrl.searchParams.get('ticker.any_of')).toBe('SPY,O:SPY261218P00560000');
    expect(withFallback.legs[0]?.source).toBe('WS');
    expect(withFallback.legs[1]?.source).toBe('REST_SNAPSHOT');
    expect(withFallback.legs[1]?.quoteQuality).toBe('ONE_SIDED_ZERO_BID');
    expect(withFallback.legs[1]?.bidSize).toBe(0);
    expect(withFallback.legs[1]?.askSize).toBe(35);
    expect(withFallback.nbbo.ok).toBe(true);
    if (withFallback.nbbo.ok) {
      expect(withFallback.nbbo.pNatMicros).toBe(490_000n);
      expect(withFallback.nbbo.qAvail).toBe(18);
    }

    // Path 3: Both WS option legs fresh, ONLY underlying missing -> REST requests ONLY [cleanUnderlying]
    wsLeg2Present = true;
    clockState = advanceMonotonicSkewedClock(undefined, 1_000_000_000n, localWallMs, [400]);
    const underlyingOnlyPort: LivePricingRuntimePort = {
      ...port,
      getLiveUnderlyingQuote: () => undefined,
    };
    const pricingUnderlyingMissing = new LivePricingService(underlyingOnlyPort, { maxQuoteAgeMs: 15_000 });
    fetchCalls.length = 0;
    const uOnlyRes = await pricingUnderlyingMissing.priceCombo('SPY', legs);
    expect(uOnlyRes.restFallbackTriggered).toBe(true);
    expect(uOnlyRes.restRequestTickers).toEqual(['SPY']);
    expect(fetchCalls).toHaveLength(1);
    expect(new URL(fetchCalls[0] ?? 'http://invalid').searchParams.get('ticker.any_of')).toBe('SPY');

    // Path 4: REST fallback returns stale last_updated (45_000 ms old) -> ClockSkew NOT contaminated, STALE_QUOTE rejected, and omitted tradeCount60s stays NaN (zero ?? snap.tradeCount fallback)
    const staleNowWallMs = 1_797_050_000_000;
    const staleLastUpdatedMs = staleNowWallMs - 45_000;
    const staleFetchCalls: string[] = [];
    const staleMockFetch: FetchFn = (url: string) => {
      staleFetchCalls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [
            {
              ticker: 'SPY',
              type: 'stocks',
              market_status: 'open',
              session: { price: 598.25, open: 595, high: 599, low: 594, close: 598, volume: 1000000 },
              last_trade: { price: 598.25, size: 100, sip_timestamp: staleLastUpdatedMs * 1_000_000 },
            },
            {
              ticker: 'O:SPY261218P00560000',
              type: 'options',
              market_status: 'open',
              details: { contract_type: 'put', exercise_style: 'american', expiration_date: '2026-12-18', shares_per_contract: 100, strike_price: 560 },
              session: {},
              last_quote: { bid: 0, ask: 0.04, bid_size: 0, ask_size: 35, last_updated: staleLastUpdatedMs * 1_000_000 },
            },
          ],
        }),
      });
    };
    const staleDomainFetch = keyRouter.createDomainFetchFn('OPTIONS_REST', staleMockFetch);
    const staleFetcher = createOptionsRestUnifiedSnapshotFetcher({ fetchFn: staleDomainFetch });
    const stalePort: LivePricingRuntimePort = {
      getLiveOptionQuoteSnapshot: (sym) =>
        sym === 'O:SPY261218P00570000'
          ? {
              symbol: sym,
              underlying: 'SPY',
              time: Math.floor(staleNowWallMs / 1_000),
              bid: 0.45,
              ask: 0.49,
              mid: 0.47,
              last: 0.47,
              size: 10,
              bidSize: 15,
              askSize: 18,
              quoteTimestampMs: staleNowWallMs - 100,
              quoteSeq: 50,
              tradeVolume: 500,
              tradeCount: 12,
              quoteQuality: 'VALID_TWO_SIDED',
            }
          : undefined,
      getLiveUnderlyingQuote: () => ({ symbol: 'SPY', price: 598.25, asOfUtcMs: staleNowWallMs - 50 }),
      fetchOptionsUnifiedSnapshot: staleFetcher,
      nowWallMs: () => staleNowWallMs,
      hrtimeNs: () => 2_000_000_000n,
    };
    const staleService = new LivePricingService(stalePort, { maxQuoteAgeMs: 15_000 });
    const staleRes = await staleService.priceCombo('SPY', [
      { symbol: 'SPY261218P00570000', side: 'buy', ratioQty: 1, minTickMicros: 10_000n },
      { symbol: 'O:SPY261218P00560000', side: 'sell', ratioQty: 1, minTickMicros: 10_000n },
    ]);
    expect(staleFetchCalls).toHaveLength(1);
    expect(staleRes.clockState.appliedOffsetMs).toBe(0);
    expect(Number.isNaN(staleRes.clockState.targetOffsetMs)).toBe(true);
    expect(staleRes.legs[0]?.tradeCount60s).toBeUndefined();
    expect(staleRes.legs[1]?.quoteAgeMs).toBe(45_000);
    expect(staleRes.nbbo.ok).toBe(false);
    if (!staleRes.nbbo.ok) {
      expect(staleRes.nbbo.reason).toBe('STALE_QUOTE');
    }
  });
});
