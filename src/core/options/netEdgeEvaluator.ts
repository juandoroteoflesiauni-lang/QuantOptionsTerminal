import type { ExchangeFeeProfile, Micros } from '../execution/brokerContract.js';
import {
  COB_LATENCY_DELTA_0,
  COB_LOGISTIC_K,
  DEFAULT_COMBO_OPRA_TICK_MICROS,
  computeCobInflectionPointX0,
  projectComboNetDebitToLegFills,
} from '../execution/cobMatching.js';
import { roundToTickMicros } from '../execution/decimalMicros.js';
import { computeIbkrComboExecutionFees, type IbkrComboLegFeeSpec } from '../execution/ibkrFees.js';
import {
  computeSyntheticNbbo,
  type SyntheticNbboLegInput,
} from '../execution/syntheticNbbo.js';
import type { OpraQuoteQuality } from '../opraOptionIntegrity.js';
import type { V22PromotedBundleDto } from '../volatility/context/v22PromotedBridge.js';
import { predictV22BgkEodTouch, type V22VrpRegime } from '../volatility/v22PromotedEngine.js';
import { priceBsm } from './blackScholes.js';
import { normCdf } from './math.js';

const TRADING_DAYS_PER_YEAR = 252;
const CALENDAR_DAYS_PER_YEAR = 365;
const DEFAULT_OPRA_MIN_TICK_MICROS: Micros = 10_000n;
const DEFAULT_MULTIPLIER = 100;
const DEFAULT_ACCOUNT_BUDGET_USD = 10_000;
const DEFAULT_MAX_RISK_PCT = 0.15;
const DEFAULT_FEE_DRAG_WARN_PCT = 12.0;
const DEFAULT_TARGET_COB_FILL_PROB = 0.75;

export type NetEdgeStrategyKind =
  | 'VERTICAL_CREDIT'
  | 'VERTICAL_DEBIT'
  | 'IRON_CONDOR'
  | 'LONG_SINGLE'
  | 'CALENDAR_DEBIT';

export type NetEdgeHorizonMatch =
  | 'EXACT_2D'
  | 'EXACT_5D'
  | 'TIME_SCALED_FROM_5D'
  | 'UNAVAILABLE';

export type CobActivityAssumed = 'LIVE_WS_NU60' | 'CONSERVATIVE_ZERO_NU60';

export interface NetEdgeLegInput {
  readonly symbol?: string;
  readonly contractType: 'C' | 'P';
  readonly side: 'buy' | 'sell';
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
  readonly minTickMicros?: Micros;
  readonly tradeCount60s?: number | null;
  readonly isIndex?: boolean;
}

export interface NetEdgeV22Input {
  readonly bundle?: V22PromotedBundleDto | null;
  readonly h2DailyVariance?: number | null;
  readonly h2StalenessFlag?: boolean | null;
  readonly h5DailyVariance?: number | null;
  readonly h5StalenessFlag?: boolean | null;
  readonly annualizedVol5d?: number | null;
  readonly regimeLabel?: V22VrpRegime | null;
}

export interface EvaluateNetEdgeInput {
  readonly strategyKind: NetEdgeStrategyKind;
  readonly legs: readonly NetEdgeLegInput[];
  readonly spot: number;
  readonly multiplier?: number;
  readonly qty?: number;
  readonly tradeDate: string;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly limitNetDebitMicros?: Micros | null;
  readonly comboTickMicros?: Micros;
  readonly rate?: number;
  readonly dividendYield?: number;
  readonly marketIvAtm?: number | null;
  readonly backLegIvAtFrontExpiry?: number | null;
  readonly v22?: NetEdgeV22Input | null;
  readonly accountBudgetUsd?: number;
  readonly maxRiskPctOfAccount?: number;
  readonly feeDragWarnPct?: number;
  readonly targetCobFillProb?: number;
  readonly monthlyCumulativeContracts?: number;
}

export interface NetEdgeEvaluationResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly strategyKind: NetEdgeStrategyKind;
  readonly horizonMatch: NetEdgeHorizonMatch;
  readonly cobActivityAssumed: CobActivityAssumed | null;
  readonly v22Regime: V22VrpRegime;
  readonly sigmaP: number;
  readonly sigmaQ: number;
  readonly bgkZeroEodTouch: number;
  readonly popPhysicalP: number | null;
  readonly popRiskNeutralQ: number | null;
  readonly edgePopDiff: number | null;
  readonly pPassMicros: Micros | null;
  readonly pMidMicros: Micros | null;
  readonly pNatMicros: Micros | null;
  readonly wComboMicros: Micros | null;
  readonly targetExecPriceMicros: Micros | null;
  readonly entryFeesMicros: Micros | null;
  readonly exitFeesMicros: Micros | null;
  readonly roundTripFeesMicros: Micros | null;
  readonly expectedSlippageMicros: Micros | null;
  readonly evGrossPhysicalMicros: Micros | null;
  readonly evNetPhysicalMicros: Micros | null;
  readonly maxRiskPerLotMicros: Micros | null;
  readonly netReturnOnRiskPct: number | null;
  readonly feeDragPctOfCredit: number;
  readonly feeDragPctOfCredit2Lots: number;
  readonly roundTripFees1LotMicros: Micros | null;
  readonly roundTripFees2LotsMicros: Micros | null;
  readonly recommendedMinLotsForFeeEfficiency: 0 | 1 | 2 | null;
  readonly feeEfficiencyWarning: boolean;
  readonly fitsAccountBudget: boolean;
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

function decimalToMicrosExact(value: number): Micros | null {
  if (!Number.isFinite(value)) return null;
  const scaled = Math.round(value * 1_000_000);
  if (!Number.isSafeInteger(scaled)) return null;
  return BigInt(scaled);
}

function invalidNetEdge(
  strategyKind: NetEdgeStrategyKind,
  reason: string,
  v22Regime: V22VrpRegime = 'UNAVAILABLE',
): NetEdgeEvaluationResult {
  return {
    ok: false,
    reason,
    strategyKind,
    horizonMatch: 'UNAVAILABLE',
    cobActivityAssumed: null,
    v22Regime,
    sigmaP: Number.NaN,
    sigmaQ: Number.NaN,
    bgkZeroEodTouch: Number.NaN,
    popPhysicalP: null,
    popRiskNeutralQ: null,
    edgePopDiff: null,
    pPassMicros: null,
    pMidMicros: null,
    pNatMicros: null,
    wComboMicros: null,
    targetExecPriceMicros: null,
    entryFeesMicros: null,
    exitFeesMicros: null,
    roundTripFeesMicros: null,
    expectedSlippageMicros: null,
    evGrossPhysicalMicros: null,
    evNetPhysicalMicros: null,
    maxRiskPerLotMicros: null,
    netReturnOnRiskPct: null,
    feeDragPctOfCredit: Number.NaN,
    feeDragPctOfCredit2Lots: Number.NaN,
    roundTripFees1LotMicros: null,
    roundTripFees2LotsMicros: null,
    recommendedMinLotsForFeeEfficiency: null,
    feeEfficiencyWarning: false,
    fitsAccountBudget: false,
  };
}

function resolveDerivedQuoteQuality(leg: NetEdgeLegInput): OpraQuoteQuality {
  if (leg.quoteQuality !== undefined) {
    return leg.quoteQuality;
  }
  if (leg.bid === 0 && leg.ask > 0) {
    return 'ONE_SIDED_ZERO_BID';
  }
  if (leg.bid > 0 && leg.bid === leg.ask) {
    return 'LOCKED_QUOTE';
  }
  if (leg.bid > leg.ask) {
    return 'CROSSED_QUOTE';
  }
  if (leg.bid > 0 && leg.ask > 0) {
    return 'VALID_TWO_SIDED';
  }
  return 'NO_QUOTE';
}

interface ResolvedV22Horizon {
  readonly horizonMatch: NetEdgeHorizonMatch;
  readonly sigmaP: number;
  readonly bgkZeroEodTouch: number;
  readonly regime: V22VrpRegime;
}

function resolvePhysicalVolatilityP(
  v22Input: NetEdgeV22Input | null | undefined,
  spot: number,
  frontDte: number,
): ResolvedV22Horizon {
  if (v22Input === null || v22Input === undefined || !Number.isFinite(frontDte) || frontDte <= 0) {
    return {
      horizonMatch: 'UNAVAILABLE',
      sigmaP: Number.NaN,
      bgkZeroEodTouch: Number.NaN,
      regime: 'UNAVAILABLE',
    };
  }

  const bundle = v22Input.bundle ?? null;
  if (bundle !== null && bundle.status !== 'VALID' && bundle.status !== 'DEGRADED') {
    return {
      horizonMatch: 'UNAVAILABLE',
      sigmaP: Number.NaN,
      bgkZeroEodTouch: Number.NaN,
      regime: 'UNAVAILABLE',
    };
  }

  const h2Var = v22Input.h2DailyVariance ?? bundle?.h2.value ?? null;
  const h2Stale = v22Input.h2StalenessFlag ?? bundle?.h2.staleness_flag ?? false;
  const rawH5Var =
    v22Input.h5DailyVariance ??
    bundle?.h5.value ??
    (isPositiveFinite(v22Input.annualizedVol5d)
      ? (v22Input.annualizedVol5d * v22Input.annualizedVol5d) / TRADING_DAYS_PER_YEAR
      : null);
  const h5Stale = v22Input.h5StalenessFlag ?? bundle?.h5.staleness_flag ?? false;
  const regime: V22VrpRegime = v22Input.regimeLabel ?? bundle?.regimeLabel ?? 'UNAVAILABLE';
  const estimatedSessions = Math.max(
    1,
    Math.round((frontDte * TRADING_DAYS_PER_YEAR) / CALENDAR_DAYS_PER_YEAR),
  );

  if (estimatedSessions === 2 && !h2Stale && isPositiveFinite(h2Var)) {
    const sigmaP = Math.sqrt(h2Var * TRADING_DAYS_PER_YEAR * (frontDte / CALENDAR_DAYS_PER_YEAR));
    const sigma2d = Math.sqrt(2 * h2Var);
    const barrier2d = spot * Math.exp(sigma2d);
    const bgkZeroEodTouch =
      bundle?.h2.bgk_zero_eod_p_touch !== null &&
      bundle?.h2.bgk_zero_eod_p_touch !== undefined &&
      Number.isFinite(bundle.h2.bgk_zero_eod_p_touch)
        ? bundle.h2.bgk_zero_eod_p_touch
        : predictV22BgkEodTouch(spot, barrier2d, sigma2d, 2);
    return {
      horizonMatch: Number.isFinite(sigmaP) && sigmaP > 0 ? 'EXACT_2D' : 'UNAVAILABLE',
      sigmaP: Number.isFinite(sigmaP) && sigmaP > 0 ? sigmaP : Number.NaN,
      bgkZeroEodTouch,
      regime,
    };
  }

  if (!h5Stale && isPositiveFinite(rawH5Var)) {
    const sigma5d = Math.sqrt(5 * rawH5Var);
    const barrier5d = spot * Math.exp(sigma5d);
    const bgk5d =
      bundle?.h5.bgk_zero_eod_p_touch !== null &&
      bundle?.h5.bgk_zero_eod_p_touch !== undefined &&
      Number.isFinite(bundle.h5.bgk_zero_eod_p_touch)
        ? bundle.h5.bgk_zero_eod_p_touch
        : predictV22BgkEodTouch(spot, barrier5d, sigma5d, 5);

    const sigmaP = Math.sqrt(rawH5Var * TRADING_DAYS_PER_YEAR * (frontDte / CALENDAR_DAYS_PER_YEAR));
    return {
      horizonMatch:
        !Number.isFinite(sigmaP) || sigmaP <= 0
          ? 'UNAVAILABLE'
          : estimatedSessions === 5
            ? 'EXACT_5D'
            : 'TIME_SCALED_FROM_5D',
      sigmaP: Number.isFinite(sigmaP) && sigmaP > 0 ? sigmaP : Number.NaN,
      bgkZeroEodTouch: bgk5d,
      regime,
    };
  }

  return {
    horizonMatch: 'UNAVAILABLE',
    sigmaP: Number.NaN,
    bgkZeroEodTouch: Number.NaN,
    regime: 'UNAVAILABLE',
  };
}

/**
 * Lognormal CDF tail probability under measure with forward drift `(r - q)` and integrated vol `sigmaSqrtT`:
 * `ln(S_T / S_0) ~ N((r - q) * T - 0.5 * sigmaSqrtT^2, sigmaSqrtT^2)`.
 * Under physical P (`r = 0, q = 0`, `sigmaSqrtT = sigma_P`), `E_P[S_T] = S_0` exact.
 */
function probTerminalAbove(
  spot: number,
  barrier: number,
  driftTerm: number,
  sigmaSqrtT: number,
): number {
  if (!isPositiveFinite(spot) || !isPositiveFinite(sigmaSqrtT)) return Number.NaN;
  if (barrier <= 0) return 1.0;
  const d2 = (Math.log(spot / barrier) + driftTerm - 0.5 * sigmaSqrtT * sigmaSqrtT) / sigmaSqrtT;
  return normCdf(d2);
}

function probTerminalBelow(
  spot: number,
  barrier: number,
  driftTerm: number,
  sigmaSqrtT: number,
): number {
  if (!isPositiveFinite(spot) || !isPositiveFinite(sigmaSqrtT)) return Number.NaN;
  if (barrier <= 0) return 0.0;
  const d2 = (Math.log(spot / barrier) + driftTerm - 0.5 * sigmaSqrtT * sigmaSqrtT) / sigmaSqrtT;
  return normCdf(-d2);
}

function resolveLegIv(leg: NetEdgeLegInput, fallbackIv: number | null | undefined): number {
  if (isPositiveFinite(leg.iv)) return leg.iv;
  if (isPositiveFinite(fallbackIv)) return fallbackIv;
  return Number.NaN;
}

function computeRiskMaxPerLotMicros(
  strategyKind: NetEdgeStrategyKind,
  legs: readonly NetEdgeLegInput[],
  refNetDebitMicros: Micros,
  multiplier: number,
): Micros | null {
  const mBig = BigInt(multiplier);
  if (strategyKind === 'LONG_SINGLE' || strategyKind === 'VERTICAL_DEBIT' || strategyKind === 'CALENDAR_DEBIT') {
    const debit = refNetDebitMicros > 0n ? refNetDebitMicros : 0n;
    return debit * mBig;
  }

  if (strategyKind === 'VERTICAL_CREDIT') {
    if (legs.length !== 2) return null;
    const buyLeg = legs.find((l) => l.side === 'buy');
    const sellLeg = legs.find((l) => l.side === 'sell');
    if (buyLeg === undefined || sellLeg === undefined || buyLeg.ratioQty !== sellLeg.ratioQty) {
      return null;
    }
    const widthMicros = decimalToMicrosExact(Math.abs(buyLeg.strike - sellLeg.strike) * sellLeg.ratioQty);
    if (widthMicros === null || widthMicros <= 0n) return null;
    const netRisk = widthMicros + refNetDebitMicros;
    return (netRisk > 0n ? netRisk : 0n) * mBig;
  }

  // strategyKind === 'IRON_CONDOR'
  const puts = legs.filter((l) => l.contractType === 'P');
  const calls = legs.filter((l) => l.contractType === 'C');
  const longPut = puts.find((l) => l.side === 'buy');
  const shortPut = puts.find((l) => l.side === 'sell');
  const shortCall = calls.find((l) => l.side === 'sell');
  const longCall = calls.find((l) => l.side === 'buy');
  if (
    puts.length !== 2 ||
    calls.length !== 2 ||
    !longPut ||
    !shortPut ||
    !shortCall ||
    !longCall ||
    longPut.ratioQty !== shortPut.ratioQty ||
    shortCall.ratioQty !== longCall.ratioQty ||
    shortPut.ratioQty !== shortCall.ratioQty
  ) {
    return null;
  }
  const putW = decimalToMicrosExact((shortPut.strike - longPut.strike) * shortPut.ratioQty);
  const callW = decimalToMicrosExact((longCall.strike - shortCall.strike) * shortCall.ratioQty);
  if (putW === null || callW === null || putW <= 0n || callW <= 0n) return null;
  const maxWing = putW >= callW ? putW : callW;
  const netRisk = maxWing + refNetDebitMicros;
  return (netRisk > 0n ? netRisk : 0n) * mBig;
}

function evaluatePopMeasure(
  strategyKind: NetEdgeStrategyKind,
  legs: readonly NetEdgeLegInput[],
  spot: number,
  refNetDebitMicros: Micros,
  driftTerm: number,
  getSigmaSqrtTForLeg: (leg: NetEdgeLegInput) => number,
): number | null {
  const refPerShare = Number(refNetDebitMicros) / 1_000_000;

  if (strategyKind === 'LONG_SINGLE') {
    const leg = legs[0];
    if (leg === undefined || leg.side !== 'buy') return null;
    const sigma = getSigmaSqrtTForLeg(leg);
    if (!isPositiveFinite(sigma)) return null;
    const debitPerShare = refPerShare / leg.ratioQty;
    if (leg.contractType === 'C') {
      const be = leg.strike + debitPerShare;
      return be <= 0 ? 1.0 : probTerminalAbove(spot, be, driftTerm, sigma);
    }
    const be = leg.strike - debitPerShare;
    return be <= 0 ? 0.0 : probTerminalBelow(spot, be, driftTerm, sigma);
  }

  if (strategyKind === 'VERTICAL_CREDIT') {
    const sellLeg = legs.find((l) => l.side === 'sell');
    const buyLeg = legs.find((l) => l.side === 'buy');
    if (!sellLeg || !buyLeg || sellLeg.contractType !== buyLeg.contractType || sellLeg.ratioQty !== buyLeg.ratioQty) {
      return null;
    }
    const sigma = getSigmaSqrtTForLeg(sellLeg);
    if (!isPositiveFinite(sigma)) return null;
    const credit = -refPerShare / sellLeg.ratioQty;
    const width = Math.abs(sellLeg.strike - buyLeg.strike);
    if (credit <= 0) return 0.0;
    if (credit >= width) return 1.0;
    if (sellLeg.contractType === 'P') {
      if (!(sellLeg.strike > buyLeg.strike)) return null;
      const be = sellLeg.strike - credit;
      return probTerminalAbove(spot, be, driftTerm, sigma);
    }
    if (!(sellLeg.strike < buyLeg.strike)) return null;
    const be = sellLeg.strike + credit;
    return probTerminalBelow(spot, be, driftTerm, sigma);
  }

  if (strategyKind === 'VERTICAL_DEBIT') {
    const buyLeg = legs.find((l) => l.side === 'buy');
    const sellLeg = legs.find((l) => l.side === 'sell');
    if (!buyLeg || !sellLeg || buyLeg.contractType !== sellLeg.contractType || buyLeg.ratioQty !== sellLeg.ratioQty) {
      return null;
    }
    const sigma = getSigmaSqrtTForLeg(buyLeg);
    if (!isPositiveFinite(sigma)) return null;
    const debit = refPerShare / buyLeg.ratioQty;
    const width = Math.abs(sellLeg.strike - buyLeg.strike);
    if (debit <= 0) return 1.0;
    if (debit >= width) return 0.0;
    if (buyLeg.contractType === 'C') {
      if (!(buyLeg.strike < sellLeg.strike)) return null;
      const be = buyLeg.strike + debit;
      return probTerminalAbove(spot, be, driftTerm, sigma);
    }
    if (!(buyLeg.strike > sellLeg.strike)) return null;
    const be = buyLeg.strike - debit;
    return be <= 0 ? 0.0 : probTerminalBelow(spot, be, driftTerm, sigma);
  }

  if (strategyKind === 'IRON_CONDOR') {
    const longPut = legs.find((l) => l.contractType === 'P' && l.side === 'buy');
    const shortPut = legs.find((l) => l.contractType === 'P' && l.side === 'sell');
    const shortCall = legs.find((l) => l.contractType === 'C' && l.side === 'sell');
    const longCall = legs.find((l) => l.contractType === 'C' && l.side === 'buy');
    if (
      !longPut ||
      !shortPut ||
      !shortCall ||
      !longCall ||
      !(longPut.strike < shortPut.strike && shortPut.strike <= shortCall.strike && shortCall.strike < longCall.strike) ||
      longPut.ratioQty !== shortPut.ratioQty ||
      shortPut.ratioQty !== shortCall.ratioQty ||
      shortCall.ratioQty !== longCall.ratioQty
    ) {
      return null;
    }
    const sigmaPut = getSigmaSqrtTForLeg(shortPut);
    const sigmaCall = getSigmaSqrtTForLeg(shortCall);
    if (!isPositiveFinite(sigmaPut) || !isPositiveFinite(sigmaCall)) return null;
    const credit = -refPerShare / shortPut.ratioQty;
    if (credit <= 0) return 0.0;
    const bLow = shortPut.strike - credit;
    const bHigh = shortCall.strike + credit;
    if (bLow >= bHigh) return 0.0;
    const putWidth = shortPut.strike - longPut.strike;
    const callWidth = longCall.strike - shortCall.strike;
    const pBelowLow =
      credit >= putWidth || bLow <= 0 ? 0.0 : probTerminalBelow(spot, bLow, driftTerm, sigmaPut);
    const pBelowHigh =
      credit >= callWidth ? 1.0 : probTerminalBelow(spot, bHigh, driftTerm, sigmaCall);
    if (!Number.isFinite(pBelowLow) || !Number.isFinite(pBelowHigh)) return null;
    return Math.max(0.0, Math.min(1.0, pBelowHigh - pBelowLow));
  }

  return null;
}

/**
 * Pure cost-aware physical net-EV evaluator combining `v2-2` physical variance, market Q IV,
 * calibrated COB target slippage (`p_fill >= 0.75`), and exact IBKR Pro Tiered round-trip fees.
 */
export function evaluateNetEdge(input: EvaluateNetEdgeInput): NetEdgeEvaluationResult {
  const { strategyKind, legs, spot } = input;
  if (legs.length < 1 || legs.length > 4) {
    return invalidNetEdge(strategyKind, 'INVALID_LEG_COUNT');
  }
  if (!isPositiveFinite(spot)) {
    return invalidNetEdge(strategyKind, 'INVALID_SPOT');
  }
  const multiplier = input.multiplier ?? DEFAULT_MULTIPLIER;
  const qty = input.qty ?? 1;
  if (!Number.isSafeInteger(multiplier) || multiplier <= 0) {
    return invalidNetEdge(strategyKind, 'INVALID_MULTIPLIER');
  }
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    return invalidNetEdge(strategyKind, 'INVALID_QTY');
  }

  const rate = input.rate ?? 0;
  const dividendYield = input.dividendYield ?? 0;
  if (!Number.isFinite(rate) || !Number.isFinite(dividendYield)) {
    return invalidNetEdge(strategyKind, 'INVALID_RATES');
  }

  const targetProb = input.targetCobFillProb ?? DEFAULT_TARGET_COB_FILL_PROB;
  if (!Number.isFinite(targetProb) || targetProb <= 0 || targetProb >= 1) {
    return invalidNetEdge(strategyKind, 'INVALID_TARGET_COB_PROB');
  }

  const nbboLegs: SyntheticNbboLegInput[] = [];
  let minFrontDte = Infinity;
  let allSameExpiration = true;
  const firstExpiration = legs[0]?.expiration ?? '';
  let minTradeCount = Infinity;
  let hasAllTradeCounts = true;

  for (const leg of legs) {
    if (!Number.isSafeInteger(leg.ratioQty) || leg.ratioQty <= 0) {
      return invalidNetEdge(strategyKind, 'INVALID_RATIO_QTY');
    }
    if (!isPositiveFinite(leg.strike) || !Number.isFinite(leg.dte) || leg.dte < 0) {
      return invalidNetEdge(strategyKind, 'INVALID_LEG_SPEC');
    }
    if (leg.expiration !== firstExpiration) {
      allSameExpiration = false;
    }
    if (leg.dte < minFrontDte) {
      minFrontDte = leg.dte;
    }
    const bidMicros = decimalToMicrosExact(leg.bid);
    const askMicros = decimalToMicrosExact(leg.ask);
    if (bidMicros === null || askMicros === null) {
      return invalidNetEdge(strategyKind, 'INVALID_LEG_QUOTES');
    }
    const quoteQuality = resolveDerivedQuoteQuality(leg);
    if (
      leg.tradeCount60s === undefined ||
      leg.tradeCount60s === null ||
      !Number.isSafeInteger(leg.tradeCount60s) ||
      leg.tradeCount60s < 0
    ) {
      hasAllTradeCounts = false;
    } else {
      minTradeCount = Math.min(minTradeCount, leg.tradeCount60s);
    }

    nbboLegs.push({
      symbol: leg.symbol ?? `${leg.contractType}_${String(leg.strike)}_${leg.expiration}`,
      side: leg.side,
      ratioQty: leg.ratioQty,
      bidMicros,
      askMicros,
      bidSize: leg.bidSize,
      askSize: leg.askSize,
      quoteQuality,
      minTickMicros: leg.minTickMicros ?? DEFAULT_OPRA_MIN_TICK_MICROS,
      ...(leg.tradeCount60s !== undefined ? { tradeCount60s: leg.tradeCount60s } : {}),
    });
  }

  if (strategyKind !== 'CALENDAR_DEBIT' && !allSameExpiration) {
    return invalidNetEdge(strategyKind, 'NON_CALENDAR_MIXED_EXPIRY');
  }
  if (strategyKind === 'CALENDAR_DEBIT' && allSameExpiration) {
    return invalidNetEdge(strategyKind, 'CALENDAR_REQUIRES_DISTINCT_EXPIRY');
  }

  const nbbo = computeSyntheticNbbo(nbboLegs);
  if (!nbbo.ok) {
    return invalidNetEdge(strategyKind, nbbo.reason);
  }

  const comboTickMicros =
    input.comboTickMicros ??
    (legs.length >= 2 ? DEFAULT_COMBO_OPRA_TICK_MICROS : (legs[0]?.minTickMicros ?? DEFAULT_OPRA_MIN_TICK_MICROS));
  if (comboTickMicros <= 0n) {
    return invalidNetEdge(strategyKind, 'INVALID_COMBO_TICK');
  }

  const cobActivityAssumed: CobActivityAssumed = hasAllTradeCounts
    ? 'LIVE_WS_NU60'
    : 'CONSERVATIVE_ZERO_NU60';
  const nu60 = hasAllTradeCounts && Number.isFinite(minTradeCount) ? minTradeCount : 0;

  let hasMissingL1Size = false;
  let hasExplicitZeroSize = false;
  let minExplicitCap = Infinity;
  for (const nl of nbbo.legs) {
    if (nl.skippedFromZeroBidCap) continue;
    const rawExecSize = nl.side === 'buy' ? nl.askSize : nl.bidSize;
    if (rawExecSize === null) {
      hasMissingL1Size = true;
    } else {
      const cap = Math.floor(rawExecSize / nl.ratioQty);
      if (rawExecSize === 0 || cap <= 0) {
        hasExplicitZeroSize = true;
      } else {
        minExplicitCap = Math.min(minExplicitCap, cap);
      }
    }
  }
  const effectiveQAvail =
    !hasExplicitZeroSize && hasMissingL1Size
      ? Math.min(qty, minExplicitCap)
      : nbbo.qAvail;

  let targetExecPriceMicros = nbbo.pNatMicros;
  if (nbbo.wComboMicros > 0n && effectiveQAvail > 0) {
    const x0 = computeCobInflectionPointX0(
      legs.length as 1 | 2 | 3 | 4,
      nbbo.wRel,
      nu60,
      qty,
      effectiveQAvail,
    );
    const logitTarget = Math.log(targetProb / (1 - targetProb));
    const alphaTarget = Math.min(
      1.0 + COB_LATENCY_DELTA_0,
      x0 + COB_LATENCY_DELTA_0 + logitTarget / COB_LOGISTIC_K,
    );
    const rawTargetFloat = Number(nbbo.pPassMicros) + alphaTarget * Number(nbbo.wComboMicros);
    const tickNum = Number(comboTickMicros);
    const ceiledTicks = Math.ceil(rawTargetFloat / tickNum);
    const candidateMicros = BigInt(ceiledTicks) * comboTickMicros;
    targetExecPriceMicros =
      candidateMicros >= nbbo.pNatMicros ? nbbo.pNatMicros : candidateMicros;
  }

  const slipPerShareMicros =
    targetExecPriceMicros > nbbo.pMidMicros ? targetExecPriceMicros - nbbo.pMidMicros : 0n;
  const mBig = BigInt(multiplier);
  const qBig = BigInt(qty);
  const expectedSlippageMicros = slipPerShareMicros * mBig * qBig;

  const projectedLegFills = projectComboNetDebitToLegFills(
    nbbo.legs,
    targetExecPriceMicros,
    comboTickMicros,
  );
  const resolvedFeePrices: readonly Micros[] =
    projectedLegFills !== null
      ? projectedLegFills.map((lf) => lf.fillPriceMicros)
      : nbbo.legs.map((nl) =>
          roundToTickMicros((nl.bidMicros + nl.askMicros) / 2n, nl.minTickMicros, 'NEAREST_HALF_EVEN'),
        );

  const entryLegSpecs: IbkrComboLegFeeSpec[] = legs.map((leg, i) => ({
    symbol: leg.symbol ?? `${leg.contractType}_${String(leg.strike)}_${leg.expiration}`,
    assetClass: 'US_OPTION',
    side: leg.side,
    ratioQty: leg.ratioQty,
    multiplier,
    fillPriceMicros: resolvedFeePrices[i] ?? 0n,
    ...(leg.isIndex !== undefined ? { isIndex: leg.isIndex } : {}),
  }));
  const exitLegSpecs: IbkrComboLegFeeSpec[] = entryLegSpecs.map((spec) => ({
    ...spec,
    side: spec.side === 'buy' ? 'sell' : 'buy',
  }));

  const exchangeProfile = input.exchangeProfile ?? 'PRO_RATA_NEUTRAL';
  const entryFees = computeIbkrComboExecutionFees({
    filledOrderQty: qty,
    legs: entryLegSpecs,
    tradeDate: input.tradeDate,
    exchangeProfile,
    ...(input.monthlyCumulativeContracts !== undefined
      ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
      : {}),
  });
  const exitFees = computeIbkrComboExecutionFees({
    filledOrderQty: qty,
    legs: exitLegSpecs,
    tradeDate: input.tradeDate,
    exchangeProfile,
    ...(input.monthlyCumulativeContracts !== undefined
      ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
      : {}),
  });
  const entryFeesMicros = entryFees.orderFees.totalFeeMicros;
  const exitFeesMicros = exitFees.orderFees.totalFeeMicros;
  const roundTripFeesMicros = entryFeesMicros + exitFeesMicros;

  const rt1Entry = computeIbkrComboExecutionFees({
    filledOrderQty: 1,
    legs: entryLegSpecs,
    tradeDate: input.tradeDate,
    exchangeProfile,
    ...(input.monthlyCumulativeContracts !== undefined
      ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
      : {}),
  });
  const rt1Exit = computeIbkrComboExecutionFees({
    filledOrderQty: 1,
    legs: exitLegSpecs,
    tradeDate: input.tradeDate,
    exchangeProfile,
    ...(input.monthlyCumulativeContracts !== undefined
      ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
      : {}),
  });
  const roundTripFees1LotMicros = rt1Entry.orderFees.totalFeeMicros + rt1Exit.orderFees.totalFeeMicros;

  const rt2Entry = computeIbkrComboExecutionFees({
    filledOrderQty: 2,
    legs: entryLegSpecs,
    tradeDate: input.tradeDate,
    exchangeProfile,
    ...(input.monthlyCumulativeContracts !== undefined
      ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
      : {}),
  });
  const rt2Exit = computeIbkrComboExecutionFees({
    filledOrderQty: 2,
    legs: exitLegSpecs,
    tradeDate: input.tradeDate,
    exchangeProfile,
    ...(input.monthlyCumulativeContracts !== undefined
      ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
      : {}),
  });
  const roundTripFees2LotsMicros = rt2Entry.orderFees.totalFeeMicros + rt2Exit.orderFees.totalFeeMicros;

  const refNetDebitMicros = input.limitNetDebitMicros ?? nbbo.pMidMicros;
  const maxRiskPerLotMicros = computeRiskMaxPerLotMicros(
    strategyKind,
    legs,
    refNetDebitMicros,
    multiplier,
  );

  const accountBudgetUsd = input.accountBudgetUsd ?? DEFAULT_ACCOUNT_BUDGET_USD;
  const maxRiskPctOfAccount = input.maxRiskPctOfAccount ?? DEFAULT_MAX_RISK_PCT;
  const maxRiskAllowedMicros =
    isPositiveFinite(accountBudgetUsd) && isPositiveFinite(maxRiskPctOfAccount)
      ? BigInt(Math.round(accountBudgetUsd * maxRiskPctOfAccount * 1_000_000))
      : 0n;

  const feeDragWarnPct = input.feeDragWarnPct ?? DEFAULT_FEE_DRAG_WARN_PCT;
  let feeDragPctOfCredit = Number.NaN;
  let feeDragPctOfCredit2Lots = Number.NaN;
  if (refNetDebitMicros < 0n) {
    const creditPerLotMicros = -refNetDebitMicros * mBig;
    if (creditPerLotMicros > 0n) {
      feeDragPctOfCredit = (Number(roundTripFees1LotMicros) / Number(creditPerLotMicros)) * 100;
      feeDragPctOfCredit2Lots = (Number(roundTripFees2LotsMicros) / Number(creditPerLotMicros * 2n)) * 100;
    }
  }
  const feeEfficiencyWarning = Number.isFinite(feeDragPctOfCredit) && feeDragPctOfCredit > feeDragWarnPct;
  const fitsAccountBudget =
    maxRiskPerLotMicros !== null && maxRiskAllowedMicros > 0n && maxRiskPerLotMicros <= maxRiskAllowedMicros;

  let recommendedMinLotsForFeeEfficiency: 0 | 1 | 2 | null = null;
  if (maxRiskPerLotMicros !== null && maxRiskAllowedMicros > 0n) {
    if (!fitsAccountBudget) {
      recommendedMinLotsForFeeEfficiency = 0;
    } else if (feeEfficiencyWarning && maxRiskPerLotMicros * 2n <= maxRiskAllowedMicros) {
      recommendedMinLotsForFeeEfficiency = 2;
    } else {
      recommendedMinLotsForFeeEfficiency = 1;
    }
  }

  const resolvedV22 = resolvePhysicalVolatilityP(input.v22, spot, minFrontDte);

  if (strategyKind === 'CALENDAR_DEBIT') {
    return {
      ok: true,
      reason: 'CALENDAR_BACK_IV_UNAVAILABLE',
      strategyKind,
      horizonMatch: resolvedV22.horizonMatch,
      cobActivityAssumed,
      v22Regime: resolvedV22.regime,
      sigmaP: resolvedV22.sigmaP,
      sigmaQ: Number.NaN,
      bgkZeroEodTouch: resolvedV22.bgkZeroEodTouch,
      popPhysicalP: null,
      popRiskNeutralQ: null,
      edgePopDiff: null,
      pPassMicros: nbbo.pPassMicros,
      pMidMicros: nbbo.pMidMicros,
      pNatMicros: nbbo.pNatMicros,
      wComboMicros: nbbo.wComboMicros,
      targetExecPriceMicros,
      entryFeesMicros,
      exitFeesMicros,
      roundTripFeesMicros,
      expectedSlippageMicros,
      evGrossPhysicalMicros: null,
      evNetPhysicalMicros: null,
      maxRiskPerLotMicros,
      netReturnOnRiskPct: null,
      feeDragPctOfCredit,
      feeDragPctOfCredit2Lots,
      roundTripFees1LotMicros,
      roundTripFees2LotsMicros,
      recommendedMinLotsForFeeEfficiency,
      feeEfficiencyWarning,
      fitsAccountBudget,
    };
  }

  // Evaluate closed-form physical P expectation and PoP under N(-0.5*sigmaP^2, sigmaP^2)
  let popPhysicalP: number | null = null;
  let evGrossPhysicalMicros: Micros | null = null;
  let evNetPhysicalMicros: Micros | null = null;
  let netReturnOnRiskPct: number | null = null;

  if (resolvedV22.horizonMatch !== 'UNAVAILABLE' && isPositiveFinite(resolvedV22.sigmaP)) {
    const rawPopP = evaluatePopMeasure(
      strategyKind,
      legs,
      spot,
      refNetDebitMicros,
      0,
      () => resolvedV22.sigmaP,
    );
    if (rawPopP !== null && Number.isFinite(rawPopP)) {
      popPhysicalP = rawPopP;
    }

    let expectedTerminalPerShareUsd = 0;
    let legsExpectationOk = true;
    for (const leg of legs) {
      const fairPayoff = priceBsm({
        spot,
        strike: leg.strike,
        timeToExpiry: 1.0,
        rate: 0,
        dividendYield: 0,
        volatility: resolvedV22.sigmaP,
        contractType: leg.contractType === 'C' ? 'call' : 'put',
      });
      if (!Number.isFinite(fairPayoff)) {
        legsExpectationOk = false;
        break;
      }
      const sign = leg.side === 'buy' ? 1 : -1;
      expectedTerminalPerShareUsd += sign * leg.ratioQty * fairPayoff;
    }

    if (legsExpectationOk) {
      const expectedTerminalMicrosPerLot = decimalToMicrosExact(expectedTerminalPerShareUsd * multiplier);
      if (expectedTerminalMicrosPerLot !== null) {
        const expectedTerminalCashMicros = expectedTerminalMicrosPerLot * qBig;
        const midCostCashMicros = nbbo.pMidMicros * mBig * qBig;
        evGrossPhysicalMicros = expectedTerminalCashMicros - midCostCashMicros;
        evNetPhysicalMicros = evGrossPhysicalMicros - expectedSlippageMicros - roundTripFeesMicros;
        if (maxRiskPerLotMicros !== null && maxRiskPerLotMicros > 0n) {
          netReturnOnRiskPct =
            (Number(evNetPhysicalMicros) / (Number(maxRiskPerLotMicros) * qty)) * 100;
        }
      }
    }
  }

  // Evaluate market Q probability of profit using market IV
  const sqrtTFront = Math.sqrt(minFrontDte / CALENDAR_DAYS_PER_YEAR);
  const qDriftTerm = (rate - dividendYield) * (minFrontDte / CALENDAR_DAYS_PER_YEAR);
  let popRiskNeutralQ: number | null = null;
  let representativeSigmaQ = Number.NaN;
  const firstLeg = legs[0];
  const firstLegIv = firstLeg ? resolveLegIv(firstLeg, input.marketIvAtm) : Number.NaN;
  if (isPositiveFinite(firstLegIv) && isPositiveFinite(sqrtTFront)) {
    representativeSigmaQ = firstLegIv * sqrtTFront;
  }

  if (isPositiveFinite(sqrtTFront)) {
    const rawPopQ = evaluatePopMeasure(
      strategyKind,
      legs,
      spot,
      refNetDebitMicros,
      qDriftTerm,
      (leg) => {
        const iv = resolveLegIv(leg, input.marketIvAtm);
        if (!isPositiveFinite(iv)) return Number.NaN;
        const s = iv * Math.sqrt(leg.dte / CALENDAR_DAYS_PER_YEAR);
        if (!Number.isFinite(representativeSigmaQ)) {
          representativeSigmaQ = s;
        }
        return s;
      },
    );
    if (rawPopQ !== null && Number.isFinite(rawPopQ)) {
      popRiskNeutralQ = rawPopQ;
    }
  }

  const edgePopDiff =
    popPhysicalP !== null && popRiskNeutralQ !== null ? popPhysicalP - popRiskNeutralQ : null;

  return {
    ok: resolvedV22.horizonMatch !== 'UNAVAILABLE',
    reason: resolvedV22.horizonMatch === 'UNAVAILABLE' ? 'V22_VOLATILITY_UNAVAILABLE' : null,
    strategyKind,
    horizonMatch: resolvedV22.horizonMatch,
    cobActivityAssumed,
    v22Regime: resolvedV22.regime,
    sigmaP: resolvedV22.sigmaP,
    sigmaQ: representativeSigmaQ,
    bgkZeroEodTouch: resolvedV22.bgkZeroEodTouch,
    popPhysicalP,
    popRiskNeutralQ,
    edgePopDiff,
    pPassMicros: nbbo.pPassMicros,
    pMidMicros: nbbo.pMidMicros,
    pNatMicros: nbbo.pNatMicros,
    wComboMicros: nbbo.wComboMicros,
    targetExecPriceMicros,
    entryFeesMicros,
    exitFeesMicros,
    roundTripFeesMicros,
    expectedSlippageMicros,
    evGrossPhysicalMicros,
    evNetPhysicalMicros,
    maxRiskPerLotMicros,
    netReturnOnRiskPct,
    feeDragPctOfCredit,
    feeDragPctOfCredit2Lots,
    roundTripFees1LotMicros,
    roundTripFees2LotsMicros,
    recommendedMinLotsForFeeEfficiency,
    feeEfficiencyWarning,
    fitsAccountBudget,
  };
}
