import type { ExchangeFeeProfile, Micros } from './brokerContract.js';
import { roundToTickMicros } from './decimalMicros.js';
import { computeIbkrComboExecutionFees, type IbkrComboLegFeeSpec } from './ibkrFees.js';
import { parseOccSymbol } from './occ.js';
import { evaluateDefinedRisk } from './riskGate.js';
import { computeSyntheticNbbo, type SyntheticNbboLegInput } from './syntheticNbbo.js';
import type { LegIntentInput, LegSide, PriceType, ResolvedLegDto, StrategyType } from './types.js';
import { classifyOpraQuoteQuality, type OpraQuoteQuality } from '../opraOptionIntegrity.js';

const DEFAULT_MULTIPLIER = 100;
const DEFAULT_OPRA_TICK_MICROS: Micros = 10_000n;

export type StrategyRollKind = 'ROLL_OUT' | 'ROLL_UNTESTED_SIDE' | 'ROLL_STRIKE_DEFEND';

export interface RollQuoteLegInput {
  readonly symbol: string;
  readonly side: LegSide;
  readonly ratioQty: number;
  readonly bid: number;
  readonly ask: number;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly quoteQuality?: OpraQuoteQuality;
  readonly minTickMicros?: Micros;
  readonly isIndex?: boolean;
}

export interface EvaluateRollTransitionInput {
  readonly strategyId: string;
  readonly openQty: number;
  readonly multiplier?: number;
  readonly tradeDate: string;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly buyingPowerMicros: Micros;
  readonly equityMicros: Micros;
  readonly maxRiskPerTradePct: string;
  readonly currentLegs: readonly RollQuoteLegInput[];
  readonly targetOpenLegs: readonly RollQuoteLegInput[];
}

export interface AtomicRollPacketSpec {
  readonly action: 'ROLL';
  readonly strategyId: string;
  readonly qty: number;
  readonly priceType: PriceType;
  readonly limitPriceAbsMicros: Micros;
  readonly netDebitPerUnitMicros: Micros;
  readonly legs: readonly ResolvedLegDto[];
}

export interface SequentialRollFallbackSpec {
  readonly closeLegs: readonly LegIntentInput[];
  readonly closeNetDebitPerUnitMicros: Micros;
  readonly openLegs: readonly LegIntentInput[];
  readonly openNetDebitPerUnitMicros: Micros;
}

export type EvaluateRollTransitionResult =
  | {
      readonly ok: false;
      readonly reason: string;
    }
  | {
      readonly ok: true;
      readonly executionMode: 'ATOMIC_SINGLE_BAG';
      readonly packetCount: 1;
      readonly transitionLegCount: number;
      readonly netRollDebitPerUnitMicros: Micros;
      readonly priceType: PriceType;
      readonly limitPriceAbsMicros: Micros;
      readonly netRollCashFlowMicros: Micros;
      readonly rollFeesMicros: Micros;
      readonly netRollAfterFeesMicros: Micros;
      readonly postRollMaxLossMicros: Micros;
      readonly buyingPowerAfterMicros: Micros;
      readonly packets: readonly [AtomicRollPacketSpec];
    }
  | {
      readonly ok: true;
      readonly executionMode: 'ATOMIC_WING_PAIR';
      readonly packetCount: 2;
      readonly transitionLegCount: 8;
      readonly putWingNetDebitPerUnitMicros: Micros;
      readonly callWingNetDebitPerUnitMicros: Micros;
      readonly netRollDebitPerUnitMicros: Micros;
      readonly priceType: PriceType;
      readonly limitPriceAbsMicros: Micros;
      readonly netRollCashFlowMicros: Micros;
      readonly rollFeesMicros: Micros;
      readonly netRollAfterFeesMicros: Micros;
      readonly packets: readonly [AtomicRollPacketSpec, AtomicRollPacketSpec];
      readonly sequentialFallback: SequentialRollFallbackSpec;
    };

export interface RollChainOptionQuote {
  readonly symbol: string;
  readonly optionType: 'C' | 'P';
  readonly strike: number;
  readonly bid: number;
  readonly ask: number;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly quoteQuality?: OpraQuoteQuality;
}

export interface RollChainExpirySlice {
  readonly expiration: string;
  readonly dte: number;
  readonly quotes: readonly RollChainOptionQuote[];
}

export interface PlanStrategyRollInput {
  readonly strategyId: string;
  readonly strategyType: StrategyType;
  readonly underlying: string;
  readonly spot: number;
  readonly openQty: number;
  readonly multiplier?: number;
  readonly tradeDate: string;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly buyingPowerMicros: Micros;
  readonly equityMicros: Micros;
  readonly maxRiskPerTradePct: string;
  readonly minRollOutDteGain?: number;
  readonly currentLegs: readonly RollQuoteLegInput[];
  readonly chainExpiries: readonly RollChainExpirySlice[];
}

export interface PlannedStrategyRollCandidate {
  readonly rollKind: StrategyRollKind;
  readonly label: string;
  readonly targetExpiration: string;
  readonly targetOpenLegs: readonly RollQuoteLegInput[];
  readonly transition: Extract<EvaluateRollTransitionResult, { readonly ok: true }>;
}

export interface PlanStrategyRollResult {
  readonly candidates: readonly PlannedStrategyRollCandidate[];
}

function toMicrosExact(value: number): Micros | null {
  if (!Number.isFinite(value)) return null;
  const scaled = Math.round(value * 1_000_000);
  if (!Number.isSafeInteger(scaled)) return null;
  return BigInt(scaled);
}

function toNbboLeg(leg: RollQuoteLegInput): SyntheticNbboLegInput | null {
  const bidMicros = toMicrosExact(leg.bid);
  const askMicros = toMicrosExact(leg.ask);
  if (bidMicros === null || askMicros === null) {
    return null;
  }
  const quoteQuality =
    leg.quoteQuality ?? classifyOpraQuoteQuality(leg.bid, leg.ask, leg.bidSize);
  return {
    symbol: leg.symbol,
    side: leg.side,
    ratioQty: leg.ratioQty,
    minTickMicros: leg.minTickMicros ?? DEFAULT_OPRA_TICK_MICROS,
    bidMicros,
    askMicros,
    bidSize: leg.bidSize,
    askSize: leg.askSize,
    quoteQuality,
  };
}

function computeTransitionRollFeesMicros(
  legs: readonly RollQuoteLegInput[],
  qty: number,
  multiplier: number,
  tradeDate: string,
  exchangeProfile: ExchangeFeeProfile,
): Micros | null {
  const feeSpecs: IbkrComboLegFeeSpec[] = [];
  for (const leg of legs) {
    const bidM = toMicrosExact(leg.bid);
    const askM = toMicrosExact(leg.ask);
    if (bidM === null || askM === null || bidM < 0n || askM <= 0n) {
      return null;
    }
    const midRounded = roundToTickMicros(
      (bidM + askM) / 2n,
      leg.minTickMicros ?? DEFAULT_OPRA_TICK_MICROS,
      'NEAREST_HALF_EVEN',
    );
    feeSpecs.push({
      symbol: leg.symbol,
      assetClass: 'US_OPTION',
      side: leg.side,
      ratioQty: leg.ratioQty,
      multiplier,
      fillPriceMicros: midRounded,
      ...(leg.isIndex !== undefined ? { isIndex: leg.isIndex } : {}),
    });
  }
  return computeIbkrComboExecutionFees({
    filledOrderQty: qty,
    legs: feeSpecs,
    tradeDate,
    exchangeProfile,
  }).orderFees.totalFeeMicros;
}

/**
 * Evaluates a roll transition between `currentLegs` and `targetOpenLegs`:
 * - `<= 4` net transition legs -> `ATOMIC_SINGLE_BAG` validated through `evaluateDefinedRisk(action: 'ROLL')`.
 * - `8` transition legs (full Iron Condor roll out) -> `ATOMIC_WING_PAIR` (`2 x 4`-leg atomic BAG rolls)
 *   plus `sequentialFallback` (`CLOSE` 4 legs -> `OPEN` 4 legs), respecting OPRA COB's 4-leg ceiling.
 */
export function evaluateRollTransition(
  input: EvaluateRollTransitionInput,
): EvaluateRollTransitionResult {
  const qty = input.openQty;
  const multiplier = input.multiplier ?? DEFAULT_MULTIPLIER;
  const exchangeProfile = input.exchangeProfile ?? 'PRO_RATA_NEUTRAL';
  if (!Number.isSafeInteger(qty) || qty < 1 || !Number.isSafeInteger(multiplier) || multiplier < 1) {
    return { ok: false, reason: 'INVALID_ORDER_QTY' };
  }
  if (input.currentLegs.length < 1 || input.targetOpenLegs.length < 1) {
    return { ok: false, reason: 'EMPTY_ROLL_LEGS' };
  }

  const currentBySym = new Map<string, RollQuoteLegInput>();
  for (const leg of input.currentLegs) {
    const parsed = parseOccSymbol(leg.symbol);
    if (parsed === null) return { ok: false, reason: 'INVALID_OCC_SYMBOL' };
    currentBySym.set(parsed.compactSymbol, { ...leg, symbol: parsed.compactSymbol });
  }

  const targetBySym = new Map<string, RollQuoteLegInput>();
  for (const leg of input.targetOpenLegs) {
    const parsed = parseOccSymbol(leg.symbol);
    if (parsed === null) return { ok: false, reason: 'INVALID_OCC_SYMBOL' };
    targetBySym.set(parsed.compactSymbol, { ...leg, symbol: parsed.compactSymbol });
  }

  const transitionLegs: RollQuoteLegInput[] = [];
  for (const [sym, curLeg] of currentBySym) {
    const tgtLeg = targetBySym.get(sym);
    if (tgtLeg !== undefined && tgtLeg.side === curLeg.side && tgtLeg.ratioQty === curLeg.ratioQty) {
      continue;
    }
    const invSide: LegSide = curLeg.side === 'sell' ? 'buy' : 'sell';
    transitionLegs.push({ ...curLeg, symbol: sym, side: invSide });
  }
  for (const [sym, tgtLeg] of targetBySym) {
    const curLeg = currentBySym.get(sym);
    if (curLeg !== undefined && curLeg.side === tgtLeg.side && curLeg.ratioQty === tgtLeg.ratioQty) {
      continue;
    }
    transitionLegs.push({ ...tgtLeg, symbol: sym });
  }

  if (transitionLegs.length < 2) {
    return { ok: false, reason: 'NO_ROLL_TRANSITION' };
  }

  const openPositions = new Map<string, number>();
  for (const [sym, curLeg] of currentBySym) {
    const signed = qty * curLeg.ratioQty * (curLeg.side === 'buy' ? 1 : -1);
    openPositions.set(sym, signed);
  }

  if (transitionLegs.length <= 4) {
    const nbboInputs: SyntheticNbboLegInput[] = [];
    for (const leg of transitionLegs) {
      const converted = toNbboLeg(leg);
      if (converted === null) return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
      nbboInputs.push(converted);
    }
    const nbbo = computeSyntheticNbbo(nbboInputs);
    if (!nbbo.ok) {
      return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
    }

    const pMid = nbbo.pMidMicros;
    const priceType: PriceType = pMid <= 0n ? 'CREDIT' : 'DEBIT';
    const limitPriceAbsMicros = pMid < 0n ? -pMid : pMid;

    const riskRes = evaluateDefinedRisk({
      action: 'ROLL',
      strategyId: input.strategyId,
      qty,
      priceType,
      limitPriceAbsMicros,
      todayEt: input.tradeDate,
      buyingPowerMicros: input.buyingPowerMicros,
      equityMicros: input.equityMicros,
      maxRiskPerTradePct: input.maxRiskPerTradePct,
      openPositionsBySymbol: openPositions,
      legs: transitionLegs.map((l) => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
    });
    if (!riskRes.ok || riskRes.payoff === null) {
      return { ok: false, reason: riskRes.ok ? 'INVALID_ROLL_PAYOFF' : riskRes.reason };
    }

    const rollFeesMicros = computeTransitionRollFeesMicros(
      transitionLegs,
      qty,
      multiplier,
      input.tradeDate,
      exchangeProfile,
    );
    if (rollFeesMicros === null) {
      return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
    }

    const scale = BigInt(qty) * BigInt(multiplier);
    const netRollCashFlowMicros = -pMid * scale;
    const netRollAfterFeesMicros = netRollCashFlowMicros - rollFeesMicros;

    const packet: AtomicRollPacketSpec = {
      action: 'ROLL',
      strategyId: input.strategyId,
      qty,
      priceType,
      limitPriceAbsMicros,
      netDebitPerUnitMicros: pMid,
      legs: riskRes.resolvedLegs,
    };

    return {
      ok: true,
      executionMode: 'ATOMIC_SINGLE_BAG',
      packetCount: 1,
      transitionLegCount: transitionLegs.length,
      netRollDebitPerUnitMicros: pMid,
      priceType,
      limitPriceAbsMicros,
      netRollCashFlowMicros,
      rollFeesMicros,
      netRollAfterFeesMicros,
      postRollMaxLossMicros: riskRes.payoff.maxLossMicros,
      buyingPowerAfterMicros: riskRes.buyingPowerAfterMicros,
      packets: [packet],
    };
  }

  // > 4 transition legs: support 8-leg Iron Condor split into two 4-leg atomic wing packets
  const putTrans = transitionLegs.filter((l) => parseOccSymbol(l.symbol)?.optionType === 'P');
  const callTrans = transitionLegs.filter((l) => parseOccSymbol(l.symbol)?.optionType === 'C');
  if (transitionLegs.length !== 8 || putTrans.length !== 4 || callTrans.length !== 4) {
    return { ok: false, reason: 'EXCEEDS_COB_4LEG_LIMIT' };
  }

  const putNbboInputs: SyntheticNbboLegInput[] = [];
  for (const leg of putTrans) {
    const converted = toNbboLeg(leg);
    if (converted === null) return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
    putNbboInputs.push(converted);
  }
  const callNbboInputs: SyntheticNbboLegInput[] = [];
  for (const leg of callTrans) {
    const converted = toNbboLeg(leg);
    if (converted === null) return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
    callNbboInputs.push(converted);
  }

  const nbboPut = computeSyntheticNbbo(putNbboInputs);
  const nbboCall = computeSyntheticNbbo(callNbboInputs);
  if (!nbboPut.ok || !nbboCall.ok) {
    return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
  }

  const putPriceType: PriceType = nbboPut.pMidMicros <= 0n ? 'CREDIT' : 'DEBIT';
  const putAbs = nbboPut.pMidMicros < 0n ? -nbboPut.pMidMicros : nbboPut.pMidMicros;
  const riskPut = evaluateDefinedRisk({
    action: 'ROLL',
    strategyId: input.strategyId,
    qty,
    priceType: putPriceType,
    limitPriceAbsMicros: putAbs,
    todayEt: input.tradeDate,
    buyingPowerMicros: input.buyingPowerMicros,
    equityMicros: input.equityMicros,
    maxRiskPerTradePct: input.maxRiskPerTradePct,
    openPositionsBySymbol: openPositions,
    legs: putTrans.map((l) => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
  });
  if (!riskPut.ok) {
    return { ok: false, reason: riskPut.reason };
  }

  const afterPutPositions = new Map<string, number>(openPositions);
  for (const leg of putTrans) {
    const prev = afterPutPositions.get(leg.symbol) ?? 0;
    const delta = qty * leg.ratioQty * (leg.side === 'buy' ? 1 : -1);
    const next = prev + delta;
    if (next === 0) afterPutPositions.delete(leg.symbol);
    else afterPutPositions.set(leg.symbol, next);
  }

  const callPriceType: PriceType = nbboCall.pMidMicros <= 0n ? 'CREDIT' : 'DEBIT';
  const callAbs = nbboCall.pMidMicros < 0n ? -nbboCall.pMidMicros : nbboCall.pMidMicros;
  const riskCall = evaluateDefinedRisk({
    action: 'ROLL',
    strategyId: input.strategyId,
    qty,
    priceType: callPriceType,
    limitPriceAbsMicros: callAbs,
    todayEt: input.tradeDate,
    buyingPowerMicros: riskPut.buyingPowerAfterMicros,
    equityMicros: input.equityMicros,
    maxRiskPerTradePct: input.maxRiskPerTradePct,
    openPositionsBySymbol: afterPutPositions,
    legs: callTrans.map((l) => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
  });
  if (!riskCall.ok) {
    return { ok: false, reason: riskCall.reason };
  }

  const putFeesMicros = computeTransitionRollFeesMicros(
    putTrans,
    qty,
    multiplier,
    input.tradeDate,
    exchangeProfile,
  );
  const callFeesMicros = computeTransitionRollFeesMicros(
    callTrans,
    qty,
    multiplier,
    input.tradeDate,
    exchangeProfile,
  );
  if (putFeesMicros === null || callFeesMicros === null) {
    return { ok: false, reason: 'INVALID_ROLL_QUOTES' };
  }
  const rollFeesMicros = putFeesMicros + callFeesMicros;

  const totalMid = nbboPut.pMidMicros + nbboCall.pMidMicros;
  const priceType: PriceType = totalMid <= 0n ? 'CREDIT' : 'DEBIT';
  const limitPriceAbsMicros = totalMid < 0n ? -totalMid : totalMid;
  const scale = BigInt(qty) * BigInt(multiplier);
  const netRollCashFlowMicros = -totalMid * scale;

  const putPacket: AtomicRollPacketSpec = {
    action: 'ROLL',
    strategyId: input.strategyId,
    qty,
    priceType: putPriceType,
    limitPriceAbsMicros: putAbs,
    netDebitPerUnitMicros: nbboPut.pMidMicros,
    legs: riskPut.resolvedLegs,
  };
  const callPacket: AtomicRollPacketSpec = {
    action: 'ROLL',
    strategyId: input.strategyId,
    qty,
    priceType: callPriceType,
    limitPriceAbsMicros: callAbs,
    netDebitPerUnitMicros: nbboCall.pMidMicros,
    legs: riskCall.resolvedLegs,
  };

  const closeAllNbbo = computeSyntheticNbbo(
    [...currentBySym.values()]
      .map((l): RollQuoteLegInput => ({ ...l, side: l.side === 'sell' ? 'buy' : 'sell' }))
      .map(toNbboLeg)
      .filter((l): l is SyntheticNbboLegInput => l !== null),
  );
  const openAllNbbo = computeSyntheticNbbo(
    [...targetBySym.values()]
      .map(toNbboLeg)
      .filter((l): l is SyntheticNbboLegInput => l !== null),
  );

  return {
    ok: true,
    executionMode: 'ATOMIC_WING_PAIR',
    packetCount: 2,
    transitionLegCount: 8,
    putWingNetDebitPerUnitMicros: nbboPut.pMidMicros,
    callWingNetDebitPerUnitMicros: nbboCall.pMidMicros,
    netRollDebitPerUnitMicros: totalMid,
    priceType,
    limitPriceAbsMicros,
    netRollCashFlowMicros,
    rollFeesMicros,
    netRollAfterFeesMicros: netRollCashFlowMicros - rollFeesMicros,
    packets: [putPacket, callPacket],
    sequentialFallback: {
      closeLegs: [...currentBySym.values()].map((l) => ({
        symbol: l.symbol,
        side: l.side === 'sell' ? 'buy' : 'sell',
        ratioQty: l.ratioQty,
      })),
      closeNetDebitPerUnitMicros: closeAllNbbo.ok ? closeAllNbbo.pMidMicros : 0n,
      openLegs: [...targetBySym.values()].map((l) => ({
        symbol: l.symbol,
        side: l.side,
        ratioQty: l.ratioQty,
      })),
      openNetDebitPerUnitMicros: openAllNbbo.ok ? openAllNbbo.pMidMicros : 0n,
    },
  };
}

function findClosestQuote(
  quotes: readonly RollChainOptionQuote[],
  optionType: 'C' | 'P',
  targetStrike: number,
): RollChainOptionQuote | undefined {
  let best: RollChainOptionQuote | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const q of quotes) {
    if (q.optionType !== optionType) continue;
    const dist = Math.abs(q.strike - targetStrike);
    if (dist < bestDist) {
      bestDist = dist;
      best = q;
    }
  }
  return best;
}

/**
 * Generates validated live roll candidates (`ROLL_OUT`, `ROLL_UNTESTED_SIDE`, `ROLL_STRIKE_DEFEND`)
 * from an open combo and hydrated multi-expiry option chain slices.
 */
export function planStrategyRoll(input: PlanStrategyRollInput): PlanStrategyRollResult {
  const parsedCurrent = input.currentLegs.map((leg) => ({
    leg,
    occ: parseOccSymbol(leg.symbol),
  }));
  if (parsedCurrent.some((item) => item.occ === null)) {
    return { candidates: [] };
  }

  const currentExpirations = new Set(
    parsedCurrent.map((item) => item.occ?.expiration ?? '').filter((e) => e !== ''),
  );
  const maxCurrentExp = [...currentExpirations].sort().at(-1) ?? '';
  const currentSlice = input.chainExpiries.find((s) => s.expiration === maxCurrentExp);
  const currentDte = currentSlice?.dte ?? 0;
  const minDteGain = input.minRollOutDteGain ?? 7;

  const candidates: PlannedStrategyRollCandidate[] = [];

  // 1. ROLL_UNTESTED_SIDE for 4-leg Iron Condor on current expiration
  if (
    input.currentLegs.length === 4 &&
    currentSlice !== undefined &&
    Number.isFinite(input.spot) &&
    input.spot > 0
  ) {
    const putLegs = parsedCurrent.filter((x) => x.occ?.optionType === 'P');
    const callLegs = parsedCurrent.filter((x) => x.occ?.optionType === 'C');
    const shortPut = putLegs.find((x) => x.leg.side === 'sell');
    const longPut = putLegs.find((x) => x.leg.side === 'buy');
    const shortCall = callLegs.find((x) => x.leg.side === 'sell');
    const longCall = callLegs.find((x) => x.leg.side === 'buy');

    if (
      shortPut?.occ !== null &&
      shortPut !== undefined &&
      longPut?.occ !== null &&
      longPut !== undefined &&
      shortCall?.occ !== null &&
      shortCall !== undefined &&
      longCall?.occ !== null &&
      longCall !== undefined
    ) {
      const spStrike = Number(shortPut.occ.strikeMicros) / 1_000_000;
      const lpStrike = Number(longPut.occ.strikeMicros) / 1_000_000;
      const scStrike = Number(shortCall.occ.strikeMicros) / 1_000_000;
      const lcStrike = Number(longCall.occ.strikeMicros) / 1_000_000;
      const putDist = input.spot - spStrike;
      const callDist = scStrike - input.spot;

      if (putDist >= callDist) {
        const putWidth = spStrike - lpStrike;
        const higherPutShorts = currentSlice.quotes
          .filter((q) => q.optionType === 'P' && q.strike > spStrike && q.strike < input.spot)
          .sort((a, b) => a.strike - b.strike);
        for (const nextShort of higherPutShorts) {
          const matchingLong = currentSlice.quotes.find(
            (q) => q.optionType === 'P' && Math.abs(q.strike - (nextShort.strike - putWidth)) <= 1e-6,
          );
          if (matchingLong === undefined) continue;
          const targetOpenLegs: readonly RollQuoteLegInput[] = [
            {
              symbol: matchingLong.symbol,
              side: 'buy',
              ratioQty: longPut.leg.ratioQty,
              bid: matchingLong.bid,
              ask: matchingLong.ask,
              bidSize: matchingLong.bidSize,
              askSize: matchingLong.askSize,
              ...(matchingLong.quoteQuality !== undefined ? { quoteQuality: matchingLong.quoteQuality } : {}),
            },
            {
              symbol: nextShort.symbol,
              side: 'sell',
              ratioQty: shortPut.leg.ratioQty,
              bid: nextShort.bid,
              ask: nextShort.ask,
              bidSize: nextShort.bidSize,
              askSize: nextShort.askSize,
              ...(nextShort.quoteQuality !== undefined ? { quoteQuality: nextShort.quoteQuality } : {}),
            },
            shortCall.leg,
            longCall.leg,
          ];
          const transition = evaluateRollTransition({
            strategyId: input.strategyId,
            openQty: input.openQty,
            ...(input.multiplier !== undefined ? { multiplier: input.multiplier } : {}),
            tradeDate: input.tradeDate,
            ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
            buyingPowerMicros: input.buyingPowerMicros,
            equityMicros: input.equityMicros,
            maxRiskPerTradePct: input.maxRiskPerTradePct,
            currentLegs: input.currentLegs,
            targetOpenLegs,
          });
          if (transition.ok && transition.netRollDebitPerUnitMicros < 0n) {
            candidates.push({
              rollKind: 'ROLL_UNTESTED_SIDE',
              label: `Roll Put Wing ${String(lpStrike)}/${String(spStrike)} -> ${String(matchingLong.strike)}/${String(nextShort.strike)}`,
              targetExpiration: currentSlice.expiration,
              targetOpenLegs,
              transition,
            });
            break;
          }
        }
      } else {
        const callWidth = lcStrike - scStrike;
        const lowerCallShorts = currentSlice.quotes
          .filter((q) => q.optionType === 'C' && q.strike < scStrike && q.strike > input.spot)
          .sort((a, b) => b.strike - a.strike);
        for (const nextShort of lowerCallShorts) {
          const matchingLong = currentSlice.quotes.find(
            (q) => q.optionType === 'C' && Math.abs(q.strike - (nextShort.strike + callWidth)) <= 1e-6,
          );
          if (matchingLong === undefined) continue;
          const targetOpenLegs: readonly RollQuoteLegInput[] = [
            longPut.leg,
            shortPut.leg,
            {
              symbol: nextShort.symbol,
              side: 'sell',
              ratioQty: shortCall.leg.ratioQty,
              bid: nextShort.bid,
              ask: nextShort.ask,
              bidSize: nextShort.bidSize,
              askSize: nextShort.askSize,
              ...(nextShort.quoteQuality !== undefined ? { quoteQuality: nextShort.quoteQuality } : {}),
            },
            {
              symbol: matchingLong.symbol,
              side: 'buy',
              ratioQty: longCall.leg.ratioQty,
              bid: matchingLong.bid,
              ask: matchingLong.ask,
              bidSize: matchingLong.bidSize,
              askSize: matchingLong.askSize,
              ...(matchingLong.quoteQuality !== undefined ? { quoteQuality: matchingLong.quoteQuality } : {}),
            },
          ];
          const transition = evaluateRollTransition({
            strategyId: input.strategyId,
            openQty: input.openQty,
            ...(input.multiplier !== undefined ? { multiplier: input.multiplier } : {}),
            tradeDate: input.tradeDate,
            ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
            buyingPowerMicros: input.buyingPowerMicros,
            equityMicros: input.equityMicros,
            maxRiskPerTradePct: input.maxRiskPerTradePct,
            currentLegs: input.currentLegs,
            targetOpenLegs,
          });
          if (transition.ok && transition.netRollDebitPerUnitMicros < 0n) {
            candidates.push({
              rollKind: 'ROLL_UNTESTED_SIDE',
              label: `Roll Call Wing ${String(scStrike)}/${String(lcStrike)} -> ${String(nextShort.strike)}/${String(matchingLong.strike)}`,
              targetExpiration: currentSlice.expiration,
              targetOpenLegs,
              transition,
            });
            break;
          }
        }
      }
    }
  }

  // 2. ROLL_OUT across future expiries (`dte >= currentDte + minDteGain`)
  const futureSlices = input.chainExpiries
    .filter((s) => s.expiration > maxCurrentExp && s.dte >= currentDte + minDteGain)
    .sort((a, b) => a.expiration.localeCompare(b.expiration));

  for (const slice of futureSlices) {
    const mappedLegs: RollQuoteLegInput[] = [];
    let allFound = true;
    for (const item of parsedCurrent) {
      if (item.occ === null) {
        allFound = false;
        break;
      }
      const strikeNum = Number(item.occ.strikeMicros) / 1_000_000;
      const match = findClosestQuote(slice.quotes, item.occ.optionType, strikeNum);
      if (match === undefined || Math.abs(match.strike - strikeNum) > 1e-6) {
        allFound = false;
        break;
      }
      mappedLegs.push({
        symbol: match.symbol,
        side: item.leg.side,
        ratioQty: item.leg.ratioQty,
        bid: match.bid,
        ask: match.ask,
        bidSize: match.bidSize,
        askSize: match.askSize,
        ...(match.quoteQuality !== undefined ? { quoteQuality: match.quoteQuality } : {}),
      });
    }
    if (!allFound) continue;

    const transition = evaluateRollTransition({
      strategyId: input.strategyId,
      openQty: input.openQty,
      ...(input.multiplier !== undefined ? { multiplier: input.multiplier } : {}),
      tradeDate: input.tradeDate,
      ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
      buyingPowerMicros: input.buyingPowerMicros,
      equityMicros: input.equityMicros,
      maxRiskPerTradePct: input.maxRiskPerTradePct,
      currentLegs: input.currentLegs,
      targetOpenLegs: mappedLegs,
    });
    if (transition.ok) {
      candidates.push({
        rollKind: 'ROLL_OUT',
        label: `Roll Out -> ${slice.expiration} (+${String(slice.dte - currentDte)}d)`,
        targetExpiration: slice.expiration,
        targetOpenLegs: mappedLegs,
        transition,
      });
    }
  }

  // 3. ROLL_STRIKE_DEFEND for 2-leg verticals on current slice (shift 1 strike away from spot)
  if (input.currentLegs.length === 2 && currentSlice !== undefined) {
    const firstOcc = parsedCurrent[0]?.occ ?? null;
    const secondOcc = parsedCurrent[1]?.occ ?? null;
    if (firstOcc !== null && secondOcc !== null && firstOcc.optionType === secondOcc.optionType) {
      const optType = firstOcc.optionType;
      const sortedQuotes = currentSlice.quotes
        .filter((q) => q.optionType === optType)
        .sort((a, b) => a.strike - b.strike);
      const stepDir = optType === 'P' ? -1 : 1;
      const shiftedLegs: RollQuoteLegInput[] = [];
      let canShift = true;
      for (const item of parsedCurrent) {
        if (item.occ === null) {
          canShift = false;
          break;
        }
        const curStrike = Number(item.occ.strikeMicros) / 1_000_000;
        const idx = sortedQuotes.findIndex((q) => Math.abs(q.strike - curStrike) <= 1e-6);
        const targetQ = idx >= 0 ? sortedQuotes[idx + stepDir] : undefined;
        if (targetQ === undefined) {
          canShift = false;
          break;
        }
        shiftedLegs.push({
          symbol: targetQ.symbol,
          side: item.leg.side,
          ratioQty: item.leg.ratioQty,
          bid: targetQ.bid,
          ask: targetQ.ask,
          bidSize: targetQ.bidSize,
          askSize: targetQ.askSize,
          ...(targetQ.quoteQuality !== undefined ? { quoteQuality: targetQ.quoteQuality } : {}),
        });
      }
      if (canShift) {
        const transition = evaluateRollTransition({
          strategyId: input.strategyId,
          openQty: input.openQty,
          ...(input.multiplier !== undefined ? { multiplier: input.multiplier } : {}),
          tradeDate: input.tradeDate,
          ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
          buyingPowerMicros: input.buyingPowerMicros,
          equityMicros: input.equityMicros,
          maxRiskPerTradePct: input.maxRiskPerTradePct,
          currentLegs: input.currentLegs,
          targetOpenLegs: shiftedLegs,
        });
        if (transition.ok) {
          candidates.push({
            rollKind: 'ROLL_STRIKE_DEFEND',
            label: `Defend Strike (${optType === 'P' ? 'Down' : 'Up'} 1 step)`,
            targetExpiration: currentSlice.expiration,
            targetOpenLegs: shiftedLegs,
            transition,
          });
        }
      }
    }
  }

  return { candidates };
}
