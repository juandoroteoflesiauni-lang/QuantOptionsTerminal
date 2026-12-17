import type { ExchangeFeeProfile, Micros } from '../execution/brokerContract.js';
import {
  computeRegimeTpSl,
  type ComputeRegimeTpSlResult,
  type DealerGammaRegimeKind,
  type RegimeTpSlStrategyFamily,
} from '../execution/regimeTpSlEngine.js';
import { computeSyntheticNbbo, type SyntheticNbboLegInput } from '../execution/syntheticNbbo.js';
import { classifyOpraQuoteQuality, type OpraQuoteQuality } from '../opraOptionIntegrity.js';
import {
  evaluateNetEdge,
  type NetEdgeEvaluationResult,
  type NetEdgeLegInput,
  type NetEdgeStrategyKind,
  type NetEdgeV22Input,
} from './netEdgeEvaluator.js';

const DEFAULT_OPRA_TICK_MICROS: Micros = 10_000n;
const DEFAULT_MULTIPLIER = 100;
const DEFAULT_MAX_REL_SPREAD = 0.25;
const DEFAULT_MAX_FEE_DRAG_PCT = 20.0;
const DEFAULT_MAX_RISK_PCT = 0.15;
const DEFAULT_MAX_LOTS = 10;

export type ViablePresetFamily =
  | 'IRON_CONDOR'
  | 'BULL_PUT_CREDIT'
  | 'BEAR_CALL_CREDIT'
  | 'IRON_BUTTERFLY'
  | 'BULL_CALL_DEBIT'
  | 'BEAR_PUT_DEBIT'
  | 'LONG_CALL'
  | 'LONG_PUT'
  | 'CALENDAR_DEBIT';

export type StrategyThesisKind = 'NEUTRAL' | 'BULLISH' | 'BEARISH' | 'VOLATILITY';

export type StrategyThesisFilter = 'OPTIMAL_TODAY' | 'ALL' | StrategyThesisKind;

export type ViableCandidateRejectReason =
  | 'INVALID_OR_ILLIQUID_QUOTES'
  | 'ZERO_EXECUTABLE_DEPTH'
  | 'WIDE_RELATIVE_SPREAD'
  | 'EXCEEDS_ACCOUNT_RISK_BUDGET'
  | 'EXCESSIVE_IBKR_FEE_DRAG';

export type ViabilityRankingBasis = 'PHYSICAL_NET_EV_ON_RISK' | 'STRUCTURAL_LIQUIDITY_FALLBACK';

export interface ViableCandidateLegInput extends NetEdgeLegInput {
  readonly quoteAgeMs?: number | null;
}

export interface ViableStrategyCandidateInput {
  readonly presetFamily: ViablePresetFamily;
  readonly thesis: StrategyThesisKind;
  readonly netEdgeKind: NetEdgeStrategyKind;
  readonly spot: number;
  readonly tradeDate: string;
  readonly legs: readonly ViableCandidateLegInput[];
  readonly maxQuoteAgeMs?: number;
  readonly v22?: NetEdgeV22Input | null;
  readonly nlvUsd: number;
  readonly availableFundsUsd?: number;
  readonly maxRiskPctOfNlv?: number;
  readonly maxRelSpreadOfMid?: number;
  readonly maxFeeDragPct?: number;
  readonly maxLotsPerOrder?: number;
  readonly multiplier?: number;
  readonly rate?: number;
  readonly dividendYield?: number;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly gammaRegime?: DealerGammaRegimeKind;
  readonly putWall?: number | null;
  readonly callWall?: number | null;
  readonly coneP05?: number | null;
  readonly coneP95?: number | null;
  readonly daysToEarnings?: number | null;
  readonly isEventVolThesis?: boolean;
}

export type ViableStrategyCandidateResult =
  | {
      readonly viable: false;
      readonly rejectReason: ViableCandidateRejectReason;
      readonly presetFamily: ViablePresetFamily;
    }
  | {
      readonly viable: true;
      readonly rejectReason: null;
      readonly presetFamily: ViablePresetFamily;
      readonly thesis: StrategyThesisKind;
      readonly netEdgeKind: NetEdgeStrategyKind;
      readonly rankingBasis: ViabilityRankingBasis;
      readonly optimalLots: number;
      readonly legs: readonly NetEdgeLegInput[];
      readonly pPassMicros: Micros;
      readonly pMidMicros: Micros;
      readonly pNatMicros: Micros;
      readonly wComboMicros: Micros;
      readonly relSpreadOfMid: number;
      readonly targetExecPriceMicros: Micros;
      readonly roundTripFeesMicros: Micros;
      readonly maxRiskTotalMicros: Micros;
      readonly feeDragPct: number;
      readonly evNetPhysicalMicros: Micros | null;
      /** Exact physical net return on risk `%`, or `Number.NaN` when physical measure is unavailable. */
      readonly netReturnOnRiskPct: number;
      readonly structuralScore: number;
      readonly respectsPutWall: boolean;
      readonly respectsCallWall: boolean;
      readonly outsidePhysicalConeP05P95: boolean;
      readonly netEdge: NetEdgeEvaluationResult;
      readonly regimeTpSl: ComputeRegimeTpSlResult;
    };

export interface ViableChainContractQuote {
  readonly symbol: string;
  readonly strike: number;
  readonly bid: number;
  readonly ask: number;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly quoteQuality?: OpraQuoteQuality;
  readonly iv?: number | null;
  readonly delta?: number | null;
  readonly openInterest?: number | null;
  readonly tradeCount60s?: number | null;
}

export interface ViableChainExpiryInput {
  readonly expiration: string;
  readonly dte: number;
  readonly calls: readonly ViableChainContractQuote[];
  readonly puts: readonly ViableChainContractQuote[];
}

export interface RankViableStrategiesInput {
  readonly underlying: string;
  readonly spot: number;
  readonly tradeDate: string;
  readonly expiries: readonly ViableChainExpiryInput[];
  readonly v22?: NetEdgeV22Input | null;
  readonly nlvUsd: number;
  readonly availableFundsUsd?: number;
  readonly maxRiskPctOfNlv?: number;
  readonly maxRelSpreadOfMid?: number;
  readonly maxFeeDragPct?: number;
  readonly maxResults?: number;
  readonly multiplier?: number;
  readonly rate?: number;
  readonly dividendYield?: number;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly gammaRegime?: DealerGammaRegimeKind;
  readonly putWall?: number | null;
  readonly callWall?: number | null;
  readonly coneP05?: number | null;
  readonly coneP95?: number | null;
  readonly daysToEarnings?: number | null;
  readonly thesisFilter?: StrategyThesisFilter;
}

export interface RankViableStrategiesResult {
  readonly ranked: readonly Extract<ViableStrategyCandidateResult, { readonly viable: true }>[];
  readonly totalEvaluated: number;
  readonly rejectedByReason: Readonly<Record<ViableCandidateRejectReason, number>>;
}

function toMicrosExact(value: number): Micros | null {
  if (!Number.isFinite(value)) return null;
  const scaled = Math.round(value * 1_000_000);
  if (!Number.isSafeInteger(scaled)) return null;
  return BigInt(scaled);
}

function absMicros(v: Micros): Micros {
  return v < 0n ? -v : v;
}

function inferWidthPerUnitMicros(
  netEdgeKind: NetEdgeStrategyKind,
  legs: readonly NetEdgeLegInput[],
): Micros | null {
  if (netEdgeKind === 'VERTICAL_CREDIT' || netEdgeKind === 'VERTICAL_DEBIT') {
    const a = legs[0];
    const b = legs[1];
    if (a === undefined || b === undefined) return null;
    return toMicrosExact(Math.abs(a.strike - b.strike) * a.ratioQty);
  }
  if (netEdgeKind === 'IRON_CONDOR') {
    const puts = legs.filter((l) => l.contractType === 'P');
    const calls = legs.filter((l) => l.contractType === 'C');
    const lp = puts.find((l) => l.side === 'buy');
    const sp = puts.find((l) => l.side === 'sell');
    const sc = calls.find((l) => l.side === 'sell');
    const lc = calls.find((l) => l.side === 'buy');
    if (lp === undefined || sp === undefined || sc === undefined || lc === undefined) {
      return null;
    }
    const pw = toMicrosExact((sp.strike - lp.strike) * sp.ratioQty);
    const cw = toMicrosExact((lc.strike - sc.strike) * sc.ratioQty);
    if (pw === null || cw === null) return null;
    return pw >= cw ? pw : cw;
  }
  return null;
}

function mapTpSlFamily(netEdgeKind: NetEdgeStrategyKind): RegimeTpSlStrategyFamily {
  switch (netEdgeKind) {
    case 'IRON_CONDOR':
      return 'IRON_CONDOR';
    case 'VERTICAL_CREDIT':
      return 'CREDIT_SPREAD';
    case 'VERTICAL_DEBIT':
      return 'DEBIT_VERTICAL';
    case 'LONG_SINGLE':
      return 'LONG_SINGLE';
    case 'CALENDAR_DEBIT':
      return 'TIME_SPREAD';
  }
}

/**
 * Evaluates a single defined-risk option strategy candidate against live OPRA liquidity,
 * relative spread (`<= 25%`), IBKR round-trip fee drag (`<= 20%`), account risk budget,
 * 1-vs-2 lot IBKR minimum fee optimization, and `v2-2` physical net EV.
 */
export function evaluateViableStrategyCandidate(
  input: ViableStrategyCandidateInput,
): ViableStrategyCandidateResult {
  const multiplier = input.multiplier ?? DEFAULT_MULTIPLIER;
  const maxRelSpread = input.maxRelSpreadOfMid ?? DEFAULT_MAX_REL_SPREAD;
  const maxFeeDragPct = input.maxFeeDragPct ?? DEFAULT_MAX_FEE_DRAG_PCT;
  const maxRiskPct = input.maxRiskPctOfNlv ?? DEFAULT_MAX_RISK_PCT;
  const maxLots = input.maxLotsPerOrder ?? DEFAULT_MAX_LOTS;
  const availUsd = input.availableFundsUsd ?? input.nlvUsd;

  const nbboLegs: SyntheticNbboLegInput[] = [];
  for (const leg of input.legs) {
    const bidMicros = toMicrosExact(leg.bid);
    const askMicros = toMicrosExact(leg.ask);
    if (bidMicros === null || askMicros === null) {
      return {
        viable: false,
        rejectReason: 'INVALID_OR_ILLIQUID_QUOTES',
        presetFamily: input.presetFamily,
      };
    }
    if (leg.side === 'sell' && bidMicros <= 0n) {
      return {
        viable: false,
        rejectReason: 'INVALID_OR_ILLIQUID_QUOTES',
        presetFamily: input.presetFamily,
      };
    }
    if (leg.side === 'buy' && askMicros <= 0n) {
      return {
        viable: false,
        rejectReason: 'INVALID_OR_ILLIQUID_QUOTES',
        presetFamily: input.presetFamily,
      };
    }
    const quality =
      leg.quoteQuality ?? classifyOpraQuoteQuality(leg.bid, leg.ask, leg.bidSize);
    nbboLegs.push({
      symbol: leg.symbol ?? `${leg.contractType}_${String(leg.strike)}_${leg.expiration}`,
      side: leg.side,
      ratioQty: leg.ratioQty,
      minTickMicros: leg.minTickMicros ?? DEFAULT_OPRA_TICK_MICROS,
      bidMicros,
      askMicros,
      bidSize: leg.bidSize,
      askSize: leg.askSize,
      quoteQuality: quality,
      ...(leg.tradeCount60s !== undefined ? { tradeCount60s: leg.tradeCount60s } : {}),
      ...(leg.quoteAgeMs !== undefined ? { quoteAgeMs: leg.quoteAgeMs } : {}),
    });
  }

  const nbbo = computeSyntheticNbbo(
    nbboLegs,
    input.maxQuoteAgeMs !== undefined ? { maxQuoteAgeMs: input.maxQuoteAgeMs } : {},
  );
  if (!nbbo.ok) {
    return {
      viable: false,
      rejectReason: 'INVALID_OR_ILLIQUID_QUOTES',
      presetFamily: input.presetFamily,
    };
  }
  if (nbbo.qAvail < 1) {
    return {
      viable: false,
      rejectReason: 'ZERO_EXECUTABLE_DEPTH',
      presetFamily: input.presetFamily,
    };
  }

  const absMid = absMicros(nbbo.pMidMicros);
  const relSpreadOfMid =
    absMid > 0n ? Number(nbbo.wComboMicros) / Number(absMid) : Number.POSITIVE_INFINITY;
  if (relSpreadOfMid > maxRelSpread) {
    return {
      viable: false,
      rejectReason: 'WIDE_RELATIVE_SPREAD',
      presetFamily: input.presetFamily,
    };
  }

  const availMicros = toMicrosExact(availUsd);
  const riskCapMicros = toMicrosExact(input.nlvUsd * maxRiskPct);
  if (availMicros === null || riskCapMicros === null || availMicros <= 0n || riskCapMicros <= 0n) {
    return {
      viable: false,
      rejectReason: 'EXCEEDS_ACCOUNT_RISK_BUDGET',
      presetFamily: input.presetFamily,
    };
  }
  const budgetMicros = availMicros <= riskCapMicros ? availMicros : riskCapMicros;

  const eval1 = evaluateNetEdge({
    strategyKind: input.netEdgeKind,
    legs: input.legs,
    spot: input.spot,
    qty: 1,
    multiplier,
    tradeDate: input.tradeDate,
    accountBudgetUsd: input.nlvUsd,
    maxRiskPctOfAccount: maxRiskPct,
    ...(input.v22 !== undefined ? { v22: input.v22 } : {}),
    ...(input.rate !== undefined ? { rate: input.rate } : {}),
    ...(input.dividendYield !== undefined ? { dividendYield: input.dividendYield } : {}),
    ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
  });

  if (
    eval1.maxRiskPerLotMicros === null ||
    eval1.maxRiskPerLotMicros <= 0n ||
    eval1.maxRiskPerLotMicros > budgetMicros
  ) {
    return {
      viable: false,
      rejectReason: 'EXCEEDS_ACCOUNT_RISK_BUDGET',
      presetFamily: input.presetFamily,
    };
  }

  const maxLotsByBudget = Number(budgetMicros / eval1.maxRiskPerLotMicros);
  const maxFeasibleLots = Math.min(maxLots, nbbo.qAvail, maxLotsByBudget);
  if (maxFeasibleLots < 1) {
    return {
      viable: false,
      rejectReason: 'EXCEEDS_ACCOUNT_RISK_BUDGET',
      presetFamily: input.presetFamily,
    };
  }

  const optimalLots =
    eval1.recommendedMinLotsForFeeEfficiency === 2 && maxFeasibleLots >= 2 ? 2 : 1;

  const evalOpt =
    optimalLots === 1
      ? eval1
      : evaluateNetEdge({
          strategyKind: input.netEdgeKind,
          legs: input.legs,
          spot: input.spot,
          qty: optimalLots,
          multiplier,
          tradeDate: input.tradeDate,
          accountBudgetUsd: input.nlvUsd,
          maxRiskPctOfAccount: maxRiskPct,
          ...(input.v22 !== undefined ? { v22: input.v22 } : {}),
          ...(input.rate !== undefined ? { rate: input.rate } : {}),
          ...(input.dividendYield !== undefined ? { dividendYield: input.dividendYield } : {}),
          ...(input.exchangeProfile !== undefined
            ? { exchangeProfile: input.exchangeProfile }
            : {}),
        });

  const rtFees = evalOpt.roundTripFeesMicros;
  const targetExec = evalOpt.targetExecPriceMicros;
  const maxRiskPerLot = evalOpt.maxRiskPerLotMicros;
  if (rtFees === null || targetExec === null || maxRiskPerLot === null) {
    return {
      viable: false,
      rejectReason: 'INVALID_OR_ILLIQUID_QUOTES',
      presetFamily: input.presetFamily,
    };
  }

  const refDebit = nbbo.pMidMicros;
  const feeDragPct =
    refDebit < 0n
      ? (Number(rtFees) / (Number(-refDebit) * multiplier * optimalLots)) * 100
      : Number.NaN;
  if (refDebit < 0n && Number.isFinite(feeDragPct) && feeDragPct > maxFeeDragPct) {
    return {
      viable: false,
      rejectReason: 'EXCESSIVE_IBKR_FEE_DRAG',
      presetFamily: input.presetFamily,
    };
  }

  const rawRor = evalOpt.netReturnOnRiskPct;
  const hasPhysical =
    evalOpt.evNetPhysicalMicros !== null &&
    rawRor !== null &&
    Number.isFinite(rawRor);

  const rankingBasis: ViabilityRankingBasis = hasPhysical
    ? 'PHYSICAL_NET_EV_ON_RISK'
    : 'STRUCTURAL_LIQUIDITY_FALLBACK';
  const netReturnOnRiskPct = hasPhysical ? rawRor : Number.NaN;
  const structuralScore =
    (1 - Math.min(1, relSpreadOfMid)) *
    (Number.isFinite(feeDragPct) ? Math.max(0, 1 - feeDragPct / 100) : 0.85);

  const shortPuts = input.legs.filter((l) => l.contractType === 'P' && l.side === 'sell');
  const shortCalls = input.legs.filter((l) => l.contractType === 'C' && l.side === 'sell');
  const putWall = input.putWall ?? null;
  const callWall = input.callWall ?? null;
  const coneP05 = input.coneP05 ?? null;
  const coneP95 = input.coneP95 ?? null;
  const respectsPutWall = putWall === null || shortPuts.every((l) => l.strike <= putWall);
  const respectsCallWall = callWall === null || shortCalls.every((l) => l.strike >= callWall);
  const outsidePhysicalConeP05P95 =
    (coneP05 === null || shortPuts.every((l) => l.strike <= coneP05)) &&
    (coneP95 === null || shortCalls.every((l) => l.strike >= coneP95));

  const minDte = Math.min(...input.legs.map((l) => l.dte));
  const regimeTpSl = computeRegimeTpSl({
    strategyFamily: mapTpSlFamily(input.netEdgeKind),
    openNetDebitMicros: refDebit,
    widthPerUnitMicros: inferWidthPerUnitMicros(input.netEdgeKind, input.legs),
    qty: optimalLots,
    multiplier,
    dteDays: minDte,
    roundTripFeesMicros: rtFees,
    comboSpreadMicros: nbbo.wComboMicros,
    gammaRegime: input.gammaRegime ?? 'UNKNOWN',
    v22Regime: evalOpt.v22Regime,
    daysToEarnings: input.daysToEarnings ?? null,
    isEventVolThesis: input.isEventVolThesis === true,
  });

  return {
    viable: true,
    rejectReason: null,
    presetFamily: input.presetFamily,
    thesis: input.thesis,
    netEdgeKind: input.netEdgeKind,
    rankingBasis,
    optimalLots,
    legs: input.legs,
    pPassMicros: nbbo.pPassMicros,
    pMidMicros: nbbo.pMidMicros,
    pNatMicros: nbbo.pNatMicros,
    wComboMicros: nbbo.wComboMicros,
    relSpreadOfMid,
    targetExecPriceMicros: targetExec,
    roundTripFeesMicros: rtFees,
    maxRiskTotalMicros: maxRiskPerLot * BigInt(optimalLots),
    feeDragPct,
    evNetPhysicalMicros: hasPhysical ? evalOpt.evNetPhysicalMicros : null,
    netReturnOnRiskPct,
    structuralScore,
    respectsPutWall,
    respectsCallWall,
    outsidePhysicalConeP05P95,
    netEdge: evalOpt,
    regimeTpSl,
  };
}

function toNetEdgeLeg(
  q: ViableChainContractQuote,
  contractType: 'C' | 'P',
  side: 'buy' | 'sell',
  expiration: string,
  dte: number,
): NetEdgeLegInput {
  return {
    symbol: q.symbol,
    contractType,
    side,
    ratioQty: 1,
    strike: q.strike,
    expiration,
    dte,
    bid: q.bid,
    ask: q.ask,
    bidSize: q.bidSize,
    askSize: q.askSize,
    ...(q.quoteQuality !== undefined ? { quoteQuality: q.quoteQuality } : {}),
    ...(q.iv !== undefined ? { iv: q.iv } : {}),
    ...(q.tradeCount60s !== undefined ? { tradeCount60s: q.tradeCount60s } : {}),
  };
}

/**
 * Generates, filters, and ranks defined-risk strategy presets (`1..4` legs) across live OPRA chain slices.
 */
export function rankViableStrategies(
  input: RankViableStrategiesInput,
): RankViableStrategiesResult {
  const rejectedByReason: Record<ViableCandidateRejectReason, number> = {
    INVALID_OR_ILLIQUID_QUOTES: 0,
    ZERO_EXECUTABLE_DEPTH: 0,
    WIDE_RELATIVE_SPREAD: 0,
    EXCEEDS_ACCOUNT_RISK_BUDGET: 0,
    EXCESSIVE_IBKR_FEE_DRAG: 0,
  };

  const candidatesToEval: ViableStrategyCandidateInput[] = [];
  const putAnchor = Math.min(
    input.putWall ?? input.spot * 0.98,
    input.coneP05 ?? input.spot * 0.98,
    input.spot * 0.99,
  );
  const callAnchor = Math.max(
    input.callWall ?? input.spot * 1.02,
    input.coneP95 ?? input.spot * 1.02,
    input.spot * 1.01,
  );

  const sharedBase = {
    spot: input.spot,
    tradeDate: input.tradeDate,
    nlvUsd: input.nlvUsd,
    ...(input.v22 !== undefined ? { v22: input.v22 } : {}),
    ...(input.availableFundsUsd !== undefined ? { availableFundsUsd: input.availableFundsUsd } : {}),
    ...(input.maxRiskPctOfNlv !== undefined ? { maxRiskPctOfNlv: input.maxRiskPctOfNlv } : {}),
    ...(input.maxRelSpreadOfMid !== undefined ? { maxRelSpreadOfMid: input.maxRelSpreadOfMid } : {}),
    ...(input.maxFeeDragPct !== undefined ? { maxFeeDragPct: input.maxFeeDragPct } : {}),
    ...(input.multiplier !== undefined ? { multiplier: input.multiplier } : {}),
    ...(input.rate !== undefined ? { rate: input.rate } : {}),
    ...(input.dividendYield !== undefined ? { dividendYield: input.dividendYield } : {}),
    ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
    ...(input.gammaRegime !== undefined ? { gammaRegime: input.gammaRegime } : {}),
    ...(input.putWall !== undefined ? { putWall: input.putWall } : {}),
    ...(input.callWall !== undefined ? { callWall: input.callWall } : {}),
    ...(input.coneP05 !== undefined ? { coneP05: input.coneP05 } : {}),
    ...(input.coneP95 !== undefined ? { coneP95: input.coneP95 } : {}),
    ...(input.daysToEarnings !== undefined ? { daysToEarnings: input.daysToEarnings } : {}),
  };

  const sortedExpiries = [...input.expiries]
    .filter((e) => e.dte >= 0)
    .sort((a, b) => a.dte - b.dte);

  for (const exp of sortedExpiries) {
    const calls = [...exp.calls].sort((a, b) => a.strike - b.strike);
    const puts = [...exp.puts].sort((a, b) => a.strike - b.strike);

    // OTM Put Credit Spreads (short put <= putAnchor)
    const shortPutIdx = puts.findLastIndex((p) => p.strike <= putAnchor);
    const shortPut = shortPutIdx >= 1 ? puts[shortPutIdx] : undefined;
    const longPut = shortPutIdx >= 1 ? puts[shortPutIdx - 1] : undefined;

    if (shortPut !== undefined && longPut !== undefined) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'BULL_PUT_CREDIT',
        thesis: 'BULLISH',
        netEdgeKind: 'VERTICAL_CREDIT',
        legs: [
          toNetEdgeLeg(shortPut, 'P', 'sell', exp.expiration, exp.dte),
          toNetEdgeLeg(longPut, 'P', 'buy', exp.expiration, exp.dte),
        ],
      });
    }

    // OTM Call Credit Spreads (short call >= callAnchor)
    const shortCallIdx = calls.findIndex((c) => c.strike >= callAnchor);
    const shortCall =
      shortCallIdx >= 0 && shortCallIdx + 1 < calls.length ? calls[shortCallIdx] : undefined;
    const longCall =
      shortCallIdx >= 0 && shortCallIdx + 1 < calls.length ? calls[shortCallIdx + 1] : undefined;

    if (shortCall !== undefined && longCall !== undefined) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'BEAR_CALL_CREDIT',
        thesis: 'BEARISH',
        netEdgeKind: 'VERTICAL_CREDIT',
        legs: [
          toNetEdgeLeg(shortCall, 'C', 'sell', exp.expiration, exp.dte),
          toNetEdgeLeg(longCall, 'C', 'buy', exp.expiration, exp.dte),
        ],
      });
    }

    // Iron Condor combining both wings
    if (
      longPut !== undefined &&
      shortPut !== undefined &&
      shortCall !== undefined &&
      longCall !== undefined &&
      shortPut.strike <= shortCall.strike
    ) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'IRON_CONDOR',
        thesis: 'NEUTRAL',
        netEdgeKind: 'IRON_CONDOR',
        legs: [
          toNetEdgeLeg(longPut, 'P', 'buy', exp.expiration, exp.dte),
          toNetEdgeLeg(shortPut, 'P', 'sell', exp.expiration, exp.dte),
          toNetEdgeLeg(shortCall, 'C', 'sell', exp.expiration, exp.dte),
          toNetEdgeLeg(longCall, 'C', 'buy', exp.expiration, exp.dte),
        ],
      });
    }

    // ATM Bull Call Debit & Long Call
    const atmCallIdx = calls.findIndex((c) => c.strike >= input.spot);
    const atmCall = atmCallIdx >= 0 ? calls[atmCallIdx] : undefined;
    const otmCallTarget = atmCallIdx >= 0 ? calls[atmCallIdx + 1] : undefined;
    if (atmCall !== undefined && otmCallTarget !== undefined) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'BULL_CALL_DEBIT',
        thesis: 'BULLISH',
        netEdgeKind: 'VERTICAL_DEBIT',
        legs: [
          toNetEdgeLeg(atmCall, 'C', 'buy', exp.expiration, exp.dte),
          toNetEdgeLeg(otmCallTarget, 'C', 'sell', exp.expiration, exp.dte),
        ],
      });
    }
    if (atmCall !== undefined) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'LONG_CALL',
        thesis: 'VOLATILITY',
        netEdgeKind: 'LONG_SINGLE',
        legs: [toNetEdgeLeg(atmCall, 'C', 'buy', exp.expiration, exp.dte)],
      });
    }

    // ATM Bear Put Debit & Long Put
    const atmPutIdx = puts.findLastIndex((p) => p.strike <= input.spot);
    const atmPut = atmPutIdx >= 0 ? puts[atmPutIdx] : undefined;
    const otmPutTarget = atmPutIdx >= 1 ? puts[atmPutIdx - 1] : undefined;
    if (atmPut !== undefined && otmPutTarget !== undefined) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'BEAR_PUT_DEBIT',
        thesis: 'BEARISH',
        netEdgeKind: 'VERTICAL_DEBIT',
        legs: [
          toNetEdgeLeg(atmPut, 'P', 'buy', exp.expiration, exp.dte),
          toNetEdgeLeg(otmPutTarget, 'P', 'sell', exp.expiration, exp.dte),
        ],
      });
    }
    if (atmPut !== undefined) {
      candidatesToEval.push({
        ...sharedBase,
        presetFamily: 'LONG_PUT',
        thesis: 'VOLATILITY',
        netEdgeKind: 'LONG_SINGLE',
        legs: [toNetEdgeLeg(atmPut, 'P', 'buy', exp.expiration, exp.dte)],
      });
    }

    // Iron Butterfly (ATM short call + ATM short put + OTM wings)
    if (
      atmCall !== undefined &&
      longCall !== undefined &&
      longPut !== undefined &&
      atmCall.strike < longCall.strike
    ) {
      const sameStrikePut = puts.find((p) => Math.abs(p.strike - atmCall.strike) <= 1e-6);
      if (sameStrikePut !== undefined && longPut.strike < sameStrikePut.strike) {
        candidatesToEval.push({
          ...sharedBase,
          presetFamily: 'IRON_BUTTERFLY',
          thesis: 'NEUTRAL',
          netEdgeKind: 'IRON_CONDOR',
          legs: [
            toNetEdgeLeg(longPut, 'P', 'buy', exp.expiration, exp.dte),
            toNetEdgeLeg(sameStrikePut, 'P', 'sell', exp.expiration, exp.dte),
            toNetEdgeLeg(atmCall, 'C', 'sell', exp.expiration, exp.dte),
            toNetEdgeLeg(longCall, 'C', 'buy', exp.expiration, exp.dte),
          ],
        });
      }
    }
  }

  // Front-to-Back ATM Call Calendar Debit when >= 2 expiries exist
  if (sortedExpiries.length >= 2) {
    const front = sortedExpiries[0];
    const back = sortedExpiries[1];
    if (front !== undefined && back !== undefined && back.dte > front.dte) {
      const frontAtm = front.calls.find((c) => c.strike >= input.spot);
      const backAtm =
        frontAtm === undefined
          ? undefined
          : back.calls.find((c) => Math.abs(c.strike - frontAtm.strike) <= 1e-6);
      if (frontAtm !== undefined && backAtm !== undefined) {
        candidatesToEval.push({
          ...sharedBase,
          presetFamily: 'CALENDAR_DEBIT',
          thesis: 'VOLATILITY',
          netEdgeKind: 'CALENDAR_DEBIT',
          legs: [
            toNetEdgeLeg(frontAtm, 'C', 'sell', front.expiration, front.dte),
            toNetEdgeLeg(backAtm, 'C', 'buy', back.expiration, back.dte),
          ],
        });
      }
    }
  }

  const viableList: Extract<ViableStrategyCandidateResult, { readonly viable: true }>[] = [];
  for (const cand of candidatesToEval) {
    const res = evaluateViableStrategyCandidate(cand);
    if (!res.viable) {
      rejectedByReason[res.rejectReason] += 1;
    } else {
      viableList.push(res);
    }
  }

  const filter = input.thesisFilter ?? 'OPTIMAL_TODAY';
  const hasAnyPhysical = viableList.some((v) => v.rankingBasis === 'PHYSICAL_NET_EV_ON_RISK');

  const filtered = viableList.filter((item) => {
    if (filter === 'ALL') return true;
    if (filter === 'OPTIMAL_TODAY') {
      if (hasAnyPhysical) {
        return item.evNetPhysicalMicros !== null && item.evNetPhysicalMicros > 0n;
      }
      return true;
    }
    return item.thesis === filter;
  });

  filtered.sort((a, b) => {
    if (a.rankingBasis !== b.rankingBasis) {
      return a.rankingBasis === 'PHYSICAL_NET_EV_ON_RISK' ? -1 : 1;
    }
    if (a.rankingBasis === 'PHYSICAL_NET_EV_ON_RISK') {
      const diff = b.netReturnOnRiskPct - a.netReturnOnRiskPct;
      if (Math.abs(diff) > 1e-12) return diff;
    }
    return b.structuralScore - a.structuralScore;
  });

  const maxResults = input.maxResults ?? 5;
  return {
    ranked: filtered.slice(0, maxResults),
    totalEvaluated: candidatesToEval.length,
    rejectedByReason,
  };
}
