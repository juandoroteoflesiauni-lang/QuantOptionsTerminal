import type { Micros } from './brokerContract.js';
import { roundToTickMicros } from './decimalMicros.js';
import type { PriceType } from './types.js';
import { evaluateWhatIfPoint, type WhatIfOptionLeg } from '../options/whatIfPayoff.js';
import type { V22VrpRegime } from '../volatility/v22PromotedEngine.js';

const DEFAULT_COMBO_TICK_MICROS: Micros = 10_000n;
const DEFAULT_MULTIPLIER = 100;
const MICROS_PER_USD_NUMBER = 1_000_000;

export type RegimeTpSlStrategyFamily =
  | 'CREDIT_SPREAD'
  | 'IRON_CONDOR'
  | 'DEBIT_VERTICAL'
  | 'LONG_SINGLE'
  | 'TIME_SPREAD';

export type DealerGammaRegimeKind = 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL' | 'UNKNOWN';

export type RegimeTpSlBucket =
  | 'CREDIT_PIN_RISK_0_2DTE'
  | 'CREDIT_NEGATIVE_GAMMA'
  | 'CREDIT_POSITIVE_GAMMA'
  | 'CREDIT_NEUTRAL_BASELINE'
  | 'DEBIT_PIN_WINDOW_0_2DTE'
  | 'DEBIT_NEGATIVE_GAMMA_TREND'
  | 'DEBIT_POSITIVE_GAMMA_MEAN_REV'
  | 'DEBIT_NEUTRAL_BASELINE'
  | 'LONG_CONVEXITY_TRAILING'
  | 'TIME_SPREAD_DEBIT';

export type RegimeTpSlWarningCode =
  | 'PIN_RISK_TIME_EXIT_1530_ET'
  | 'EVENT_GAP_HAZARD'
  | 'TP_CONSUMED_BY_FRICTION'
  | 'THETA_HALF_LIFE_HAZARD';

export interface T0ImpliedSpotPricingInput {
  readonly spot: number;
  readonly rate: number;
  readonly dividendYield: number;
  readonly model?: 'american' | 'european';
  readonly legs: readonly WhatIfOptionLeg[];
}

export interface ImpliedSpotT0Bounds {
  readonly tpSpotLow: number;
  readonly tpSpotHigh: number;
  readonly slSpotLow: number;
  readonly slSpotHigh: number;
}

export interface ComputeRegimeTpSlInput {
  readonly strategyFamily: RegimeTpSlStrategyFamily;
  /** Entry net debit per unit/share (`< 0n` net credit, `> 0n` net debit). */
  readonly openNetDebitMicros: Micros;
  /** Spread width per unit/share (`> 0n` for defined verticals & condors; `null` for 1-leg/time spreads). */
  readonly widthPerUnitMicros: Micros | null;
  readonly qty: number;
  readonly multiplier?: number;
  readonly comboTickMicros?: Micros;
  readonly dteDays: number;
  readonly roundTripFeesMicros: Micros;
  readonly comboSpreadMicros: Micros;
  readonly gammaRegime: DealerGammaRegimeKind;
  readonly v22Regime?: V22VrpRegime;
  readonly daysToEarnings?: number | null;
  readonly isEventVolThesis?: boolean;
  readonly t0Pricing?: T0ImpliedSpotPricingInput;
}

export type ComputeRegimeTpSlResult =
  | {
      readonly ok: false;
      readonly reason:
        | 'INVALID_QTY_OR_MULTIPLIER'
        | 'INVALID_TICK_OR_FRICTION'
        | 'INVALID_DTE'
        | 'INVALID_CREDIT_STRUCTURE'
        | 'INVALID_DEBIT_VERTICAL'
        | 'INVALID_DEBIT_STRUCTURE';
    }
  | {
      readonly ok: true;
      readonly regimeBucket: RegimeTpSlBucket;
      readonly recommendedRuleKind: 'BRACKET' | 'TRAILING_TP';
      readonly triggerMode: 'TICK_SPOT' | 'BAR_CLOSE';
      readonly barTimeframe: '15m' | null;
      readonly debounceMs: number;
      readonly hysteresisBps: number;
      readonly closePriceType: PriceType;
      readonly tpCloseNetDebitMicros: Micros;
      readonly tpClosePriceAbsMicros: Micros;
      readonly tpGrossPnlMicros: Micros;
      readonly tpNetPnlMicros: Micros;
      readonly tpCaptureOrRoiPct: number;
      readonly slCloseNetDebitMicros: Micros;
      readonly slClosePriceAbsMicros: Micros;
      readonly slGrossPnlMicros: Micros;
      readonly slNetPnlMicros: Micros;
      readonly slLossPctOfBasis: number;
      readonly netRewardToRiskRatio: number;
      readonly trailingActivationProfitUnitMicros: Micros;
      readonly trailingPctBps: number;
      readonly impliedSpotT0: ImpliedSpotT0Bounds;
      readonly warnings: readonly RegimeTpSlWarningCode[];
    };

export type TpSlConversionMode =
  | 'BY_CLOSE_NET_DEBIT'
  | 'BY_TARGET_NET_PNL_USD'
  | 'BY_CAPTURE_OR_ROI_PCT';

export interface ConvertTpSlTargetInput {
  readonly mode: TpSlConversionMode;
  readonly openNetDebitMicros: Micros;
  readonly qty: number;
  readonly multiplier?: number;
  readonly comboTickMicros?: Micros;
  readonly roundTripFeesMicros: Micros;
  readonly valueMicros?: Micros;
  readonly pctValue?: number;
}

export type ConvertTpSlTargetResult =
  | {
      readonly ok: false;
      readonly reason: 'INVALID_CONVERSION_INPUT';
    }
  | {
      readonly ok: true;
      readonly closePriceType: PriceType | 'EVEN';
      readonly closeNetDebitMicros: Micros;
      readonly closePriceAbsMicros: Micros;
      readonly grossPnlMicros: Micros;
      readonly netPnlMicros: Micros;
      readonly captureOrRoiPct: number;
      readonly netRoiOnBasisPct: number;
    };

function absMicros(value: Micros): Micros {
  return value < 0n ? -value : value;
}

function divideNearestHalfEven(numerator: bigint, denominator: bigint): bigint {
  return roundToTickMicros(numerator, denominator, 'NEAREST_HALF_EVEN') / denominator;
}

function evaluateT0GrossPnlUsd(
  spotEval: number,
  pricing: T0ImpliedSpotPricingInput,
  qty: number,
  multiplier: number,
): number {
  const maxHorizonDays = Math.max(
    1,
    ...pricing.legs.map((l) => l.timeToExpiry * 365),
  );
  const pt = evaluateWhatIfPoint({
    spot: spotEval,
    legs: pricing.legs,
    rate: pricing.rate,
    dividendYield: pricing.dividendYield,
    ivShiftPts: 0,
    elapsedDays: 0,
    horizonDte: maxHorizonDays,
    contracts: qty,
    contractMultiplier: multiplier,
    model: pricing.model ?? 'american',
  });
  return pt.pnlT0;
}

/**
 * Deterministic 64-iteration bisection on the T+0 payoff curve (`elapsedDays = 0, ivShiftPts = 0`)
 * finding the implied underlying spot closest to `s0` on the downside (`LOW`: `(0, s0]`) or
 * upside (`HIGH`: `[s0, +inf)`). Returns `Number.NaN` when the target P&L is unreachable on that side.
 */
export function solveImpliedSpotT0Side(
  targetGrossPnlUsd: number,
  side: 'LOW' | 'HIGH',
  pricing: T0ImpliedSpotPricingInput,
  qty: number,
  multiplier: number,
): number {
  const s0 = pricing.spot;
  if (
    !Number.isFinite(s0) ||
    s0 <= 0 ||
    !Number.isFinite(targetGrossPnlUsd) ||
    pricing.legs.length === 0
  ) {
    return Number.NaN;
  }

  const strikes = pricing.legs.map((l) => l.strike).filter((k) => Number.isFinite(k) && k > 0);
  const nodeSet = new Set<number>();

  if (side === 'LOW') {
    const sMin = Math.max(0.01, Math.min(s0 * 0.25, ...strikes.map((k) => k * 0.5)));
    for (let i = 0; i <= 60; i += 1) {
      nodeSet.add(s0 * Math.pow(sMin / s0, i / 60));
    }
    for (const k of strikes) {
      if (k > sMin && k < s0) {
        nodeSet.add(k);
      }
    }
  } else {
    const sMax = Math.max(s0 * 2.5, ...strikes.map((k) => k * 1.5));
    for (let i = 0; i <= 60; i += 1) {
      nodeSet.add(s0 * Math.pow(sMax / s0, i / 60));
    }
    for (const k of strikes) {
      if (k > s0 && k < sMax) {
        nodeSet.add(k);
      }
    }
  }

  const nodes = [...nodeSet].sort((a, b) => (side === 'LOW' ? b - a : a - b));
  const firstNode = nodes[0];
  if (firstNode === undefined) {
    return Number.NaN;
  }

  const f = (s: number): number =>
    evaluateT0GrossPnlUsd(s, pricing, qty, multiplier) - targetGrossPnlUsd;

  let prevS = firstNode;
  let prevF = f(prevS);
  if (!Number.isFinite(prevF)) {
    return Number.NaN;
  }
  if (Math.abs(prevF) <= 1e-9) {
    return prevS;
  }

  for (let idx = 1; idx < nodes.length; idx += 1) {
    const curS = nodes[idx];
    if (curS === undefined) continue;
    const curF = f(curS);
    if (!Number.isFinite(curF)) continue;
    if (Math.abs(curF) <= 1e-9) {
      return curS;
    }
    if ((prevF < 0 && curF > 0) || (prevF > 0 && curF < 0)) {
      let loS = prevS < curS ? prevS : curS;
      let hiS = prevS < curS ? curS : prevS;
      let loF = f(loS);
      for (let step = 0; step < 64; step += 1) {
        const midS = 0.5 * (loS + hiS);
        const midF = f(midS);
        if (!Number.isFinite(midF)) {
          return Number.NaN;
        }
        if (Math.abs(midF) <= 1e-11) {
          return midS;
        }
        if ((loF < 0 && midF > 0) || (loF > 0 && midF < 0)) {
          hiS = midS;
        } else {
          loS = midS;
          loF = midF;
        }
      }
      return 0.5 * (loS + hiS);
    }
    prevS = curS;
    prevF = curF;
  }

  return Number.NaN;
}

/**
 * Pure regime-aware TP/SL calibrator in exact `Micros` across Credit, Debit Vertical,
 * 1-Leg Long Convexity, and Time Spreads, enforcing IBKR round-trip fee + COB spread floors
 * and solving T+0 implied underlying spots on both branches.
 */
export function computeRegimeTpSl(input: ComputeRegimeTpSlInput): ComputeRegimeTpSlResult {
  const qty = input.qty;
  const multiplier = input.multiplier ?? DEFAULT_MULTIPLIER;
  if (!Number.isSafeInteger(qty) || qty < 1 || !Number.isSafeInteger(multiplier) || multiplier < 1) {
    return { ok: false, reason: 'INVALID_QTY_OR_MULTIPLIER' };
  }
  const tick = input.comboTickMicros ?? DEFAULT_COMBO_TICK_MICROS;
  if (tick <= 0n || input.roundTripFeesMicros < 0n || input.comboSpreadMicros < 0n) {
    return { ok: false, reason: 'INVALID_TICK_OR_FRICTION' };
  }
  if (!Number.isFinite(input.dteDays) || input.dteDays < 0) {
    return { ok: false, reason: 'INVALID_DTE' };
  }

  const openDebit = input.openNetDebitMicros;
  const width = input.widthPerUnitMicros;
  const dte = input.dteDays;
  const rtFees = input.roundTripFeesMicros;
  const spread = input.comboSpreadMicros;
  const v22Regime = input.v22Regime ?? 'UNAVAILABLE';
  const dteErn = input.daysToEarnings ?? null;
  const isEventThesis = input.isEventVolThesis === true;
  const scale = BigInt(qty) * BigInt(multiplier);

  const warnings: RegimeTpSlWarningCode[] = [];
  const eventHazard =
    dteErn !== null && Number.isFinite(dteErn) && dteErn >= 0 && dteErn <= dte && !isEventThesis;

  let regimeBucket: RegimeTpSlBucket;
  let recommendedRuleKind: 'BRACKET' | 'TRAILING_TP';
  let triggerMode: 'TICK_SPOT' | 'BAR_CLOSE';
  let barTimeframe: '15m' | null;
  let closePriceType: PriceType;
  let tpCloseDebit: Micros;
  let slCloseDebit: Micros;
  let trailingActivationProfitUnitMicros: Micros;
  let trailingPctBps: number;

  if (input.strategyFamily === 'CREDIT_SPREAD' || input.strategyFamily === 'IRON_CONDOR') {
    if (openDebit >= 0n || width === null || width <= -openDebit) {
      return { ok: false, reason: 'INVALID_CREDIT_STRUCTURE' };
    }
    const creditU = -openDebit;
    const maxLossU = width - creditU;
    let tpBps: number;
    let slBps: number;
    let tActBps: number;

    if (dte <= 2) {
      regimeBucket = 'CREDIT_PIN_RISK_0_2DTE';
      tpBps = 3500;
      slBps = 12500;
      triggerMode = 'TICK_SPOT';
      barTimeframe = null;
      recommendedRuleKind = 'BRACKET';
      tActBps = 2500;
      trailingPctBps = 1000;
      warnings.push('PIN_RISK_TIME_EXIT_1530_ET');
    } else if (input.gammaRegime === 'NEGATIVE') {
      regimeBucket = 'CREDIT_NEGATIVE_GAMMA';
      tpBps = 4000;
      slBps = 13000;
      triggerMode = 'TICK_SPOT';
      barTimeframe = null;
      recommendedRuleKind = 'BRACKET';
      tActBps = 3000;
      trailingPctBps = 1000;
    } else if (input.gammaRegime === 'POSITIVE' && dte >= 5) {
      regimeBucket = 'CREDIT_POSITIVE_GAMMA';
      tpBps = v22Regime === 'ELEVATED_VRP' ? 5500 : 5000;
      slBps = 17500;
      triggerMode = 'BAR_CLOSE';
      barTimeframe = '15m';
      recommendedRuleKind = 'BRACKET';
      tActBps = 4500;
      trailingPctBps = 1200;
    } else {
      regimeBucket = 'CREDIT_NEUTRAL_BASELINE';
      tpBps = 5000;
      slBps = 15500;
      triggerMode = 'BAR_CLOSE';
      barTimeframe = '15m';
      recommendedRuleKind = 'BRACKET';
      tActBps = 4000;
      trailingPctBps = 1200;
    }

    if (eventHazard) {
      warnings.push('EVENT_GAP_HAZARD');
      tpBps = Math.max(2000, Math.floor((tpBps * 75) / 100));
    }

    const rawTpU = (creditU * BigInt(tpBps)) / 10_000n;
    const minProfitTotal = rtFees + spread * scale + tick * scale;
    const minProfitU = (minProfitTotal + scale - 1n) / scale;
    const maxFeasibleU = creditU > tick ? creditU - tick : creditU;

    let effTpU: Micros;
    if (minProfitU > maxFeasibleU) {
      warnings.push('TP_CONSUMED_BY_FRICTION');
      effTpU = maxFeasibleU;
    } else {
      effTpU = rawTpU >= minProfitU ? rawTpU : minProfitU;
    }

    tpCloseDebit = roundToTickMicros(creditU - effTpU, tick, 'FLOOR');
    if (creditU > tick && tpCloseDebit < tick) {
      tpCloseDebit = tick;
    }

    const rawSlU = (creditU * BigInt(slBps)) / 10_000n;
    const maxSlU = maxLossU > tick ? maxLossU - tick : maxLossU;
    const effSlU = rawSlU <= maxSlU ? rawSlU : maxSlU;
    slCloseDebit = roundToTickMicros(creditU + effSlU, tick, 'CEIL');
    if (width > tick && slCloseDebit > width - tick) {
      slCloseDebit = width - tick;
    }

    trailingActivationProfitUnitMicros = (creditU * BigInt(tActBps)) / 10_000n;
    closePriceType = 'DEBIT';
  } else if (input.strategyFamily === 'DEBIT_VERTICAL') {
    if (openDebit <= 0n || width === null || width <= openDebit) {
      return { ok: false, reason: 'INVALID_DEBIT_VERTICAL' };
    }
    const debitU = openDebit;
    let tpBps: number;
    let slBps: number;

    if (dte <= 2) {
      regimeBucket = 'DEBIT_PIN_WINDOW_0_2DTE';
      tpBps = 6500;
      slBps = 4000;
      triggerMode = 'TICK_SPOT';
      barTimeframe = null;
      warnings.push('PIN_RISK_TIME_EXIT_1530_ET');
    } else if (input.gammaRegime === 'NEGATIVE') {
      regimeBucket = 'DEBIT_NEGATIVE_GAMMA_TREND';
      tpBps = 9000;
      slBps = 4000;
      triggerMode = 'TICK_SPOT';
      barTimeframe = null;
    } else if (input.gammaRegime === 'POSITIVE') {
      regimeBucket = 'DEBIT_POSITIVE_GAMMA_MEAN_REV';
      tpBps = 6500;
      slBps = 4500;
      triggerMode = 'BAR_CLOSE';
      barTimeframe = '15m';
    } else {
      regimeBucket = 'DEBIT_NEUTRAL_BASELINE';
      tpBps = 8000;
      slBps = 4500;
      triggerMode = 'BAR_CLOSE';
      barTimeframe = '15m';
    }

    recommendedRuleKind = 'BRACKET';
    const tActBps = 4500;
    trailingPctBps = 1500;

    if (eventHazard) {
      warnings.push('EVENT_GAP_HAZARD');
      tpBps = Math.max(3000, Math.floor((tpBps * 75) / 100));
    }

    const rawTpU = (debitU * BigInt(tpBps)) / 10_000n;
    const minProfitTotal = rtFees + spread * scale + tick * scale;
    const minProfitU = (minProfitTotal + scale - 1n) / scale;
    const maxProfitU = width - debitU;
    const maxFeasibleU = maxProfitU > tick ? maxProfitU - tick : maxProfitU;

    let effTpU: Micros;
    if (minProfitU > maxFeasibleU) {
      warnings.push('TP_CONSUMED_BY_FRICTION');
      effTpU = maxFeasibleU;
    } else {
      effTpU = rawTpU >= minProfitU ? rawTpU : minProfitU;
    }

    let tpCreditAbs = roundToTickMicros(debitU + effTpU, tick, 'CEIL');
    if (width > tick && tpCreditAbs > width - tick) {
      tpCreditAbs = width - tick;
    }
    tpCloseDebit = -tpCreditAbs;

    const rawSlU = (debitU * BigInt(slBps)) / 10_000n;
    const maxSlU = debitU > tick ? debitU - tick : debitU;
    const effSlU = rawSlU <= maxSlU ? rawSlU : maxSlU;
    let slCreditAbs = roundToTickMicros(debitU - effSlU, tick, 'FLOOR');
    if (debitU > tick && slCreditAbs < tick) {
      slCreditAbs = tick;
    }
    slCloseDebit = -slCreditAbs;

    trailingActivationProfitUnitMicros = (debitU * BigInt(tActBps)) / 10_000n;
    closePriceType = 'CREDIT';
  } else {
    if (openDebit <= 0n) {
      return { ok: false, reason: 'INVALID_DEBIT_STRUCTURE' };
    }
    const debitU = openDebit;
    regimeBucket =
      input.strategyFamily === 'LONG_SINGLE' ? 'LONG_CONVEXITY_TRAILING' : 'TIME_SPREAD_DEBIT';
    let tpBps = 7500;
    const slBps = 3200;
    triggerMode = 'TICK_SPOT';
    barTimeframe = null;
    recommendedRuleKind = 'TRAILING_TP';
    const tActBps = 3500;
    trailingPctBps = 1500;

    if (dte <= 3) {
      warnings.push('THETA_HALF_LIFE_HAZARD');
    }
    if (eventHazard) {
      warnings.push('EVENT_GAP_HAZARD');
      tpBps = Math.max(3000, Math.floor((tpBps * 75) / 100));
    }

    const rawTpU = (debitU * BigInt(tpBps)) / 10_000n;
    const minProfitTotal = rtFees + spread * scale + tick * scale;
    const minProfitU = (minProfitTotal + scale - 1n) / scale;
    const effTpU = rawTpU >= minProfitU ? rawTpU : minProfitU;
    const tpCreditAbs = roundToTickMicros(debitU + effTpU, tick, 'CEIL');
    tpCloseDebit = -tpCreditAbs;

    const rawSlU = (debitU * BigInt(slBps)) / 10_000n;
    const maxSlU = debitU > tick ? debitU - tick : debitU;
    const effSlU = rawSlU <= maxSlU ? rawSlU : maxSlU;
    let slCreditAbs = roundToTickMicros(debitU - effSlU, tick, 'FLOOR');
    if (debitU > tick && slCreditAbs < tick) {
      slCreditAbs = tick;
    }
    slCloseDebit = -slCreditAbs;

    trailingActivationProfitUnitMicros = (debitU * BigInt(tActBps)) / 10_000n;
    closePriceType = 'CREDIT';
  }

  const tpGrossPnlMicros = -(openDebit + tpCloseDebit) * scale;
  const tpNetPnlMicros = tpGrossPnlMicros - rtFees;
  const slGrossPnlMicros = -(openDebit + slCloseDebit) * scale;
  const slNetPnlMicros = slGrossPnlMicros - rtFees;

  const basisAbsTotal = absMicros(openDebit) * scale;
  const tpCaptureOrRoiPct =
    basisAbsTotal > 0n ? (Number(tpGrossPnlMicros) / Number(basisAbsTotal)) * 100 : Number.NaN;
  const slLossPctOfBasis =
    basisAbsTotal > 0n ? (Number(-slGrossPnlMicros) / Number(basisAbsTotal)) * 100 : Number.NaN;
  const netRewardToRiskRatio =
    tpNetPnlMicros > 0n && slNetPnlMicros < 0n
      ? Number(tpNetPnlMicros) / Number(-slNetPnlMicros)
      : Number.NaN;

  let impliedSpotT0: ImpliedSpotT0Bounds = {
    tpSpotLow: Number.NaN,
    tpSpotHigh: Number.NaN,
    slSpotLow: Number.NaN,
    slSpotHigh: Number.NaN,
  };
  if (input.t0Pricing !== undefined) {
    const tpGrossUsd = Number(tpGrossPnlMicros) / MICROS_PER_USD_NUMBER;
    const slGrossUsd = Number(slGrossPnlMicros) / MICROS_PER_USD_NUMBER;
    impliedSpotT0 = {
      tpSpotLow: solveImpliedSpotT0Side(tpGrossUsd, 'LOW', input.t0Pricing, qty, multiplier),
      tpSpotHigh: solveImpliedSpotT0Side(tpGrossUsd, 'HIGH', input.t0Pricing, qty, multiplier),
      slSpotLow: solveImpliedSpotT0Side(slGrossUsd, 'LOW', input.t0Pricing, qty, multiplier),
      slSpotHigh: solveImpliedSpotT0Side(slGrossUsd, 'HIGH', input.t0Pricing, qty, multiplier),
    };
  }

  return {
    ok: true,
    regimeBucket,
    recommendedRuleKind,
    triggerMode,
    barTimeframe,
    debounceMs: triggerMode === 'TICK_SPOT' ? 2500 : 0,
    hysteresisBps: triggerMode === 'TICK_SPOT' ? 15 : 0,
    closePriceType,
    tpCloseNetDebitMicros: tpCloseDebit,
    tpClosePriceAbsMicros: absMicros(tpCloseDebit),
    tpGrossPnlMicros,
    tpNetPnlMicros,
    tpCaptureOrRoiPct,
    slCloseNetDebitMicros: slCloseDebit,
    slClosePriceAbsMicros: absMicros(slCloseDebit),
    slGrossPnlMicros,
    slNetPnlMicros,
    slLossPctOfBasis,
    netRewardToRiskRatio,
    trailingActivationProfitUnitMicros,
    trailingPctBps,
    impliedSpotT0,
    warnings,
  };
}

/**
 * Interactive bijection between close limit net debit, target net USD P&L (after IBKR fees),
 * and % capture / ROI on initial basis.
 */
export function convertTpSlTarget(input: ConvertTpSlTargetInput): ConvertTpSlTargetResult {
  const openDebit = input.openNetDebitMicros;
  const qty = input.qty;
  const multiplier = input.multiplier ?? DEFAULT_MULTIPLIER;
  const tick = input.comboTickMicros ?? DEFAULT_COMBO_TICK_MICROS;
  const rtFees = input.roundTripFeesMicros;

  if (
    openDebit === 0n ||
    !Number.isSafeInteger(qty) ||
    qty < 1 ||
    !Number.isSafeInteger(multiplier) ||
    multiplier < 1 ||
    tick <= 0n ||
    rtFees < 0n
  ) {
    return { ok: false, reason: 'INVALID_CONVERSION_INPUT' };
  }

  const scale = BigInt(qty) * BigInt(multiplier);
  const basisTotal = absMicros(openDebit) * scale;
  let closeNetDebitMicros: Micros;

  if (input.mode === 'BY_CLOSE_NET_DEBIT') {
    if (input.valueMicros === undefined) {
      return { ok: false, reason: 'INVALID_CONVERSION_INPUT' };
    }
    closeNetDebitMicros = roundToTickMicros(input.valueMicros, tick, 'NEAREST_HALF_EVEN');
  } else if (input.mode === 'BY_TARGET_NET_PNL_USD') {
    if (input.valueMicros === undefined) {
      return { ok: false, reason: 'INVALID_CONVERSION_INPUT' };
    }
    const desiredGrossTotal = input.valueMicros + rtFees;
    const grossUnit = divideNearestHalfEven(desiredGrossTotal, scale);
    closeNetDebitMicros = roundToTickMicros(-(openDebit + grossUnit), tick, 'NEAREST_HALF_EVEN');
  } else {
    if (input.pctValue === undefined || !Number.isFinite(input.pctValue)) {
      return { ok: false, reason: 'INVALID_CONVERSION_INPUT' };
    }
    const scaledCents = Math.round(input.pctValue * 100);
    if (!Number.isSafeInteger(scaledCents)) {
      return { ok: false, reason: 'INVALID_CONVERSION_INPUT' };
    }
    const bps = BigInt(scaledCents);
    const grossUnit = divideNearestHalfEven(absMicros(openDebit) * bps, 10_000n);
    closeNetDebitMicros = roundToTickMicros(-(openDebit + grossUnit), tick, 'NEAREST_HALF_EVEN');
  }

  const closePriceType: PriceType | 'EVEN' =
    closeNetDebitMicros > 0n ? 'DEBIT' : closeNetDebitMicros < 0n ? 'CREDIT' : 'EVEN';
  const grossPnlMicros = -(openDebit + closeNetDebitMicros) * scale;
  const netPnlMicros = grossPnlMicros - rtFees;
  const captureOrRoiPct = (Number(grossPnlMicros) / Number(basisTotal)) * 100;
  const netRoiOnBasisPct = (Number(netPnlMicros) / Number(basisTotal)) * 100;

  return {
    ok: true,
    closePriceType,
    closeNetDebitMicros,
    closePriceAbsMicros: absMicros(closeNetDebitMicros),
    grossPnlMicros,
    netPnlMicros,
    captureOrRoiPct,
    netRoiOnBasisPct,
  };
}
