import { MICROS_PER_DOLLAR, parseDecimalToMicros, percentOf } from './decimalMicros.js';
import { isValidCalendarDate, parseOccSymbol } from './occ.js';
import type { OccSymbol } from './occ.js';
import type { ComboPricing } from './comboPricing.js';
import { isLegSide, isOrderAction, isPriceType } from './types.js';
import type { LegIntentInput, OrderAction, PriceType, ResolvedLegDto, RiskWarning } from './types.js';

/** Only a verified long calendar or diagonal can offset a nearer short. */
export function definedTimeSpread(legs: readonly LegIntentInput[], closing = false): 'CALENDAR' | 'DIAGONAL' | null {
  if (legs.length !== 2) return null;
  const long = legs.find(l => l.side === (closing ? 'sell' : 'buy'));
  const short = legs.find(l => l.side === (closing ? 'buy' : 'sell'));
  if (!long || !short || !Number.isSafeInteger(long.ratioQty) || !Number.isSafeInteger(short.ratioQty)
      || short.ratioQty < 1 || long.ratioQty < short.ratioQty) return null;
  const a = parseOccSymbol(long.symbol);
  const b = parseOccSymbol(short.symbol);
  if (!a || !b || a.underlying !== b.underlying || a.optionType !== b.optionType
      || a.expiration <= b.expiration) return null;
  return a.strikeMicros === b.strikeMicros ? 'CALENDAR' : 'DIAGONAL';
}

export interface DefinedRiskInput {
  readonly timeSpread?: 'CALENDAR' | 'DIAGONAL' | null;
  readonly action: OrderAction;
  readonly strategyId?: string | null;
  readonly qty: number;
  readonly legs: readonly LegIntentInput[];
  readonly priceType: PriceType;
  readonly limitPriceAbsMicros: bigint;
  readonly todayEt: string;
  /** Signed, integral option quantities keyed by compact or padded OCC symbol. */
  readonly openPositionsBySymbol: ReadonlyMap<string, number>;
  readonly buyingPowerMicros: bigint;
  readonly equityMicros: bigint;
  readonly maxRiskPerTradePct: string;
  readonly comboPricing?: Pick<ComboPricing, 'naturalSigned' | 'passiveSigned'>;
}

export interface ExactBreakeven {
  readonly numeratorMicros: bigint;
  readonly denominator: bigint;
}

export interface ExpirationPayoff {
  readonly maxLossMicros: bigint;
  /** Null for unlimited profit or undetermined time value at the first expiry. */
  readonly profitIndeterminate?: boolean;
  readonly maxProfitMicros: bigint | null;
  readonly breakevens: readonly ExactBreakeven[];
  readonly zeroPayoffIntervals: readonly { readonly fromMicros: bigint; readonly toMicros: bigint | null }[];
}

export type RiskGateError = 'INVALID_LEG_COUNT' | 'INVALID_ORDER_QTY' | 'INVALID_OCC_SYMBOL'
  | 'DUPLICATE_OCC_SYMBOL' | 'INVALID_RATIO_QTY' | 'INVALID_LEG_SIDE' | 'INVALID_TODAY_ET'
  | 'INVALID_OPEN_POSITION' | 'INVALID_ACCOUNT_RISK_INPUT' | 'INVALID_LIMIT_PRICE'
  | 'INVALID_COMBO_PRICING' | 'INVALID_PRICE_TYPE' | 'INVALID_ORDER_ACTION' | 'CLOSE_REQUIRES_STRATEGY_ID' | 'OPPOSITE_POSITION_EXISTS_USE_CLOSE'
  | 'CROSSING_ZERO_FORBIDDEN' | 'EXPIRED_OPTION_LEG' | 'MIXED_OPEN_UNDERLYING_OR_EXPIRATION'
  | 'INVALID_ROLL_STRUCTURE'
  | 'NAKED_SHORT_OR_UNPROTECTED_WING' | 'NON_POSITIVE_MAX_PROFIT' | 'INSUFFICIENT_BUYING_POWER'
  | 'MAX_RISK_PCT_EXCEEDED';

export type DefinedRiskResult =
  | { readonly ok: false; readonly reason: RiskGateError }
  | { readonly ok: true; readonly resolvedLegs: readonly ResolvedLegDto[];
      /** The expiry payoff of a newly opened combo. */
      readonly payoff: ExpirationPayoff | null;
      readonly buyingPowerAfterMicros: bigint;
      readonly riskPctOfEquity: number | null;
      readonly warnings: readonly RiskWarning[] };

export function computeCloseComboQty(openComboQty: number, closePct: 50 | 100):
  | { readonly ok: true; readonly qty: number }
  | { readonly ok: false; readonly reason: 'INVALID_ORDER_QTY' | 'CLOSE_50_PCT_REQUIRES_MIN_QTY_2' } {
  if (!Number.isSafeInteger(openComboQty)) return { ok: false, reason: 'INVALID_ORDER_QTY' };
  if (closePct === 50 && openComboQty < 2) {
    return { ok: false, reason: 'CLOSE_50_PCT_REQUIRES_MIN_QTY_2' };
  }
  if (openComboQty < 1) return { ok: false, reason: 'INVALID_ORDER_QTY' };
  return { ok: true, qty: closePct === 50 ? Math.floor(openComboQty / 2) : openComboQty };
}

export type ReduceComboQtyResult =
  | {
      readonly ok: true;
      readonly qty: number;
      readonly resolvedAction: 'REDUCE' | 'CLOSE';
      readonly remainingQty: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'INVALID_ORDER_QTY' | 'REDUCE_EXCEEDS_OPEN_QTY';
    };

export function computeReduceComboQty(openComboQty: number, reduceLots: number): ReduceComboQtyResult {
  if (
    !Number.isSafeInteger(openComboQty) ||
    openComboQty < 1 ||
    !Number.isSafeInteger(reduceLots) ||
    reduceLots < 1
  ) {
    return { ok: false, reason: 'INVALID_ORDER_QTY' };
  }
  if (reduceLots > openComboQty) {
    return { ok: false, reason: 'REDUCE_EXCEEDS_OPEN_QTY' };
  }
  return {
    ok: true,
    qty: reduceLots,
    resolvedAction: reduceLots === openComboQty ? 'CLOSE' : 'REDUCE',
    remainingQty: openComboQty - reduceLots,
  };
}

interface OptionQuantity {
  readonly option: OccSymbol;
  readonly qty: bigint;
}

type Exposure = { longQty: bigint; shortQty: bigint };

function addExposure(exposures: Map<string, Exposure>, position: OptionQuantity): string {
  const { underlying, expiration, optionType } = position.option;
  const key = [underlying, expiration, optionType].join('/');
  const exposure = exposures.get(key) ?? { longQty: 0n, shortQty: 0n };
  if (position.qty > 0n) exposure.longQty += position.qty;
  else exposure.shortQty -= position.qty;
  exposures.set(key, exposure);
  return key;
}

function isNakedAfterOrder(
  holdings: ReadonlyMap<string, OptionQuantity>, changes: ReadonlyMap<string, OptionQuantity>, opening: boolean,
): boolean {
  const order = new Map<string, Exposure>();
  for (const change of changes.values()) addExposure(order, change);
  if (opening && [...order.values()].some(item => item.shortQty > item.longQty)) return true;

  const before = new Map<string, Exposure>();
  const after = new Map<string, Exposure>();
  for (const [symbol, holding] of holdings) {
    addExposure(before, holding);
    const change = changes.get(symbol);
    addExposure(after, change === undefined ? holding : { ...holding, qty: holding.qty + change.qty });
  }
  for (const [symbol, change] of changes) {
    if (!holdings.has(symbol)) addExposure(after, change);
  }
  for (const key of order.keys()) {
    const previous = before.get(key) ?? { longQty: 0n, shortQty: 0n };
    const projected = after.get(key);
    if (projected === undefined) continue;
    const uncovered = projected.shortQty - projected.longQty;
    if (uncovered <= 0n) continue;
    // A negative call tail is unbounded even if this order reduces the short quantity.
    if (key.endsWith('/C') || uncovered > previous.shortQty - previous.longQty
        || projected.longQty < previous.longQty) return true;
  }
  return false;
}

function reduceBreakeven(numerator: bigint, denominator: bigint): ExactBreakeven {
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  let divisor = numerator;
  let remainder = denominator;
  while (remainder !== 0n) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  return { numeratorMicros: numerator / divisor, denominator: denominator / divisor };
}

function evaluateExpirationPayoff(
  positions: readonly OptionQuantity[], entryCashMicros: bigint,
): ExpirationPayoff | null {
  const strikes = new Set([0n, ...positions.map(position => position.option.strikeMicros)]);
  const nodes = [...strikes].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const lastStrike = nodes.at(-1);
  if (lastStrike === undefined) return null;
  nodes.push(lastStrike + MICROS_PER_DOLLAR);
  const callSlope = positions.reduce((sum, position) =>
    position.option.optionType === 'C' ? sum + position.qty : sum, 0n);
  if (callSlope < 0n) return null;

  const roots: ExactBreakeven[] = [];
  const zeroPayoffIntervals: { fromMicros: bigint; toMicros: bigint | null }[] = [];
  let low = 0n;
  let high = 0n;
  let previous: { spot: bigint; value: bigint } | undefined;
  for (const spot of nodes) {
    let value = entryCashMicros;
    for (const { option, qty } of positions) {
      const difference = option.optionType === 'C' ? spot - option.strikeMicros : option.strikeMicros - spot;
      if (difference > 0n) value += difference * qty;
    }
    if (value < low) low = value;
    if (value > high) high = value;
    if (value === 0n) roots.push({ numeratorMicros: spot, denominator: 1n });
    if (previous !== undefined) {
      if (previous.value === 0n && value === 0n) {
        const last = zeroPayoffIntervals.at(-1);
        if (last?.toMicros === previous.spot) last.toMicros = spot;
        else zeroPayoffIntervals.push({ fromMicros: previous.spot, toMicros: spot });
      } else if (previous.value * value < 0n) {
        const change = value - previous.value;
        roots.push(reduceBreakeven(previous.spot * change - previous.value * (spot - previous.spot), change));
      }
    }
    previous = { spot, value };
  }
  if (previous !== undefined) {
    if (callSlope > 0n && previous.value < 0n) {
      roots.push(reduceBreakeven(previous.spot * callSlope - previous.value, callSlope));
    } else if (callSlope === 0n && previous.value === 0n) {
      const last = zeroPayoffIntervals.at(-1);
      if (last?.toMicros === previous.spot) last.toMicros = null;
      else zeroPayoffIntervals.push({ fromMicros: previous.spot, toMicros: null });
    }
  }

  const breakevens = roots.filter(({ numeratorMicros, denominator }) => !zeroPayoffIntervals.some(
    ({ fromMicros, toMicros }) => numeratorMicros >= fromMicros * denominator
      && (toMicros === null || numeratorMicros <= toMicros * denominator),
  ));
  return { maxLossMicros: -low * 100n, maxProfitMicros: callSlope === 0n ? high * 100n : null,
    breakevens, zeroPayoffIntervals };
}

export function evaluateDefinedRisk(input: DefinedRiskInput): DefinedRiskResult {
  if (!Number.isSafeInteger(input.qty) || input.qty < 1) return { ok: false, reason: 'INVALID_ORDER_QTY' };
  if (input.legs.length < 2 || input.legs.length > 4) return { ok: false, reason: 'INVALID_LEG_COUNT' };
  if (!isValidCalendarDate(input.todayEt)) return { ok: false, reason: 'INVALID_TODAY_ET' };
  if (!isOrderAction(input.action)) return { ok: false, reason: 'INVALID_ORDER_ACTION' };
  if (!isPriceType(input.priceType)) return { ok: false, reason: 'INVALID_PRICE_TYPE' };
  if (input.action === 'ROLL') {
    return evaluateRollDefinedRisk(input);
  }
  const opening = input.action === 'OPEN';
  if (!opening && (input.strategyId == null || input.strategyId.trim() === '')) {
    return { ok: false, reason: 'CLOSE_REQUIRES_STRATEGY_ID' };
  }
  if (input.limitPriceAbsMicros <= 0n) return { ok: false, reason: 'INVALID_LIMIT_PRICE' };
  const holdings = new Map<string, OptionQuantity>();
  for (const [symbol, signedQty] of input.openPositionsBySymbol) {
    const option = parseOccSymbol(symbol);
    if (option === null || !Number.isSafeInteger(signedQty)) return { ok: false, reason: 'INVALID_OPEN_POSITION' };
    const previous = holdings.get(option.compactSymbol);
    const qty = previous === undefined ? BigInt(signedQty) : previous.qty + BigInt(signedQty);
    holdings.set(option.compactSymbol, { option, qty });
  }

  const resolvedLegs: ResolvedLegDto[] = [];
  const changes = new Map<string, OptionQuantity>();
  const positionGroups = new Set<string>();
  for (const leg of input.legs) {
    const option = parseOccSymbol(leg.symbol);
    if (option === null) return { ok: false, reason: 'INVALID_OCC_SYMBOL' };
    const symbol = option.compactSymbol;
    if (changes.has(symbol)) return { ok: false, reason: 'DUPLICATE_OCC_SYMBOL' };
    if (!Number.isSafeInteger(leg.ratioQty) || leg.ratioQty < 1) return { ok: false, reason: 'INVALID_RATIO_QTY' };
    if (!isLegSide(leg.side)) return { ok: false, reason: 'INVALID_LEG_SIDE' };
    if (option.expiration < input.todayEt) return { ok: false, reason: 'EXPIRED_OPTION_LEG' };
    const holding = holdings.get(symbol);
    const held = holding === undefined ? 0n : holding.qty;
    const contracts = BigInt(input.qty) * BigInt(leg.ratioQty);
    const buys = leg.side === 'buy';
    const qty = buys ? contracts : -contracts;
    if (opening && (buys ? held < 0n : held > 0n)) {
      return { ok: false, reason: 'OPPOSITE_POSITION_EXISTS_USE_CLOSE' };
    }
    if (!opening && (buys ? held >= 0n || qty > -held : held <= 0n || -qty > held)) {
      return { ok: false, reason: 'CROSSING_ZERO_FORBIDDEN' };
    }
    changes.set(symbol, { option, qty });
    positionGroups.add([option.underlying, option.expiration].join('/'));
    resolvedLegs.push({ symbol, side: leg.side, ratioQty: leg.ratioQty,
      positionIntent: opening ? (buys ? 'buy_to_open' : 'sell_to_open') : (buys ? 'buy_to_close' : 'sell_to_close') });
  }

  const timed = input.timeSpread != null && input.timeSpread === definedTimeSpread(input.legs, !opening);
  if (opening && !timed && positionGroups.size !== 1) return { ok: false, reason: 'MIXED_OPEN_UNDERLYING_OR_EXPIRATION' };
  if (timed) {
    // Check each expiry suffix so a long cannot cover two shorts or expire before either one.
    const first = changes.values().next().value;
    const byDate = new Map<string, bigint>();
    for (const { option, qty } of [...holdings.values(), ...changes.values()]) {
      if (option.underlying !== first?.option.underlying || option.optionType !== first.option.optionType) continue;
      byDate.set(option.expiration, (byDate.get(option.expiration) ?? 0n) + qty);
    }
    let residual = 0n;
    for (const date of [...byDate.keys()].sort().reverse()) {
      residual += byDate.get(date) ?? 0n;
      if (residual < 0n) return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
    }
  }
  if (!timed && isNakedAfterOrder(holdings, changes, opening)) return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
  let buyingPowerAfterMicros = input.buyingPowerMicros;
  let riskPctOfEquity: number | null = null;
  let payoff: ExpirationPayoff | null = null;
  let riskAboveWarning = false;
  if (opening) {
    const riskCap = parseDecimalToMicros(input.maxRiskPerTradePct);
    if (input.equityMicros <= 0n || riskCap === null || riskCap < 0n) {
      return { ok: false, reason: 'INVALID_ACCOUNT_RISK_INPUT' };
    }
    const premium = input.limitPriceAbsMicros * BigInt(input.qty);
    payoff = evaluateExpirationPayoff([...changes.values()], input.priceType === 'CREDIT' ? premium : -premium);
    if (payoff === null) return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
    // Intrinsic value at the first expiry bounds loss. It cannot determine
    // profit or breakevens while the long still has time to maturity.
    if (timed) payoff = { ...payoff, profitIndeterminate: payoff.maxProfitMicros !== null, maxProfitMicros: null, breakevens: [], zeroPayoffIntervals: [] };
    if (payoff.maxProfitMicros === 0n) return { ok: false, reason: 'NON_POSITIVE_MAX_PROFIT' };
    if (payoff.maxLossMicros > input.buyingPowerMicros) return { ok: false, reason: 'INSUFFICIENT_BUYING_POWER' };
    if (payoff.maxLossMicros * 100n * MICROS_PER_DOLLAR > riskCap * input.equityMicros) {
      return { ok: false, reason: 'MAX_RISK_PCT_EXCEEDED' };
    }
    buyingPowerAfterMicros -= payoff.maxLossMicros;
    riskPctOfEquity = percentOf(payoff.maxLossMicros, input.equityMicros);
    riskAboveWarning = payoff.maxLossMicros * 100n > 2n * input.equityMicros;
  }

  const warnings: RiskWarning[] = [];
  if (input.equityMicros > 0n && buyingPowerAfterMicros * 10n < input.equityMicros) {
    warnings.push('LOW_BP_BUFFER_LT_10PCT');
  }
  if (riskAboveWarning) warnings.push('RISK_ABOVE_2PCT_WARN');
  if (input.comboPricing !== undefined) {
    const { naturalSigned, passiveSigned } = input.comboPricing;
    const spread = passiveSigned - naturalSigned;
    if (spread < 0n) return { ok: false, reason: 'INVALID_COMBO_PRICING' };
    const twiceMid = naturalSigned + passiveSigned;
    const twiceAbsMid = twiceMid < 0n ? -twiceMid : twiceMid;
    if (spread > 150_000n || 10n * spread > twiceAbsMid) {
      warnings.push('WIDE_COMBO_SPREAD_WARN');
    }
  }
  return { ok: true, resolvedLegs, payoff, buyingPowerAfterMicros, riskPctOfEquity, warnings };
}

function evaluateRollDefinedRisk(input: DefinedRiskInput): DefinedRiskResult {
  if (input.strategyId == null || input.strategyId.trim() === '') {
    return { ok: false, reason: 'CLOSE_REQUIRES_STRATEGY_ID' };
  }
  if (input.limitPriceAbsMicros < 0n) {
    return { ok: false, reason: 'INVALID_LIMIT_PRICE' };
  }

  const holdings = new Map<string, OptionQuantity>();
  for (const [symbol, signedQty] of input.openPositionsBySymbol) {
    const option = parseOccSymbol(symbol);
    if (option === null || !Number.isSafeInteger(signedQty)) {
      return { ok: false, reason: 'INVALID_OPEN_POSITION' };
    }
    const previous = holdings.get(option.compactSymbol);
    const qty = previous === undefined ? BigInt(signedQty) : previous.qty + BigInt(signedQty);
    holdings.set(option.compactSymbol, { option, qty });
  }

  const resolvedLegs: ResolvedLegDto[] = [];
  const changes = new Map<string, OptionQuantity>();
  const underlyings = new Set<string>();
  const openedExpiries = new Set<string>();
  const touchedExpiries = new Set<string>();
  let closingCount = 0;
  let openingCount = 0;

  for (const leg of input.legs) {
    const option = parseOccSymbol(leg.symbol);
    if (option === null) return { ok: false, reason: 'INVALID_OCC_SYMBOL' };
    const symbol = option.compactSymbol;
    if (changes.has(symbol)) return { ok: false, reason: 'DUPLICATE_OCC_SYMBOL' };
    if (!Number.isSafeInteger(leg.ratioQty) || leg.ratioQty < 1) {
      return { ok: false, reason: 'INVALID_RATIO_QTY' };
    }
    if (!isLegSide(leg.side)) return { ok: false, reason: 'INVALID_LEG_SIDE' };
    if (option.expiration < input.todayEt) return { ok: false, reason: 'EXPIRED_OPTION_LEG' };

    underlyings.add(option.underlying);
    touchedExpiries.add(option.expiration);
    const held = holdings.get(symbol)?.qty ?? 0n;
    const contracts = BigInt(input.qty) * BigInt(leg.ratioQty);
    const buys = leg.side === 'buy';
    const delta = buys ? contracts : -contracts;
    const isOpposing = buys ? held < 0n : held > 0n;

    let positionIntent: ResolvedLegDto['positionIntent'];
    if (isOpposing) {
      if (buys ? delta > -held : -delta > held) {
        return { ok: false, reason: 'CROSSING_ZERO_FORBIDDEN' };
      }
      positionIntent = buys ? 'buy_to_close' : 'sell_to_close';
      closingCount += 1;
    } else {
      positionIntent = buys ? 'buy_to_open' : 'sell_to_open';
      openingCount += 1;
      openedExpiries.add(option.expiration);
    }

    changes.set(symbol, { option, qty: delta });
    resolvedLegs.push({
      symbol,
      side: leg.side,
      ratioQty: leg.ratioQty,
      positionIntent,
    });
  }

  if (underlyings.size !== 1) {
    return { ok: false, reason: 'MIXED_OPEN_UNDERLYING_OR_EXPIRATION' };
  }
  if (closingCount < 1 || openingCount < 1) {
    return { ok: false, reason: 'INVALID_ROLL_STRUCTURE' };
  }

  const targetUnderlying = [...underlyings][0];
  if (targetUnderlying === undefined) {
    return { ok: false, reason: 'MIXED_OPEN_UNDERLYING_OR_EXPIRATION' };
  }

  const beforeMap = new Map<string, OptionQuantity>();
  for (const [sym, pos] of holdings) {
    if (pos.option.underlying === targetUnderlying && pos.qty !== 0n) {
      beforeMap.set(sym, pos);
    }
  }

  const afterMap = new Map<string, OptionQuantity>();
  const unionSymbols = new Set<string>([...beforeMap.keys(), ...changes.keys()]);
  for (const sym of unionSymbols) {
    const bPos = beforeMap.get(sym);
    const cPos = changes.get(sym);
    const opt = bPos?.option ?? cPos?.option;
    if (opt === undefined) continue;
    const nextQty = (bPos?.qty ?? 0n) + (cPos?.qty ?? 0n);
    if (nextQty !== 0n) {
      afterMap.set(sym, { option: opt, qty: nextQty });
    }
  }

  const bucketKey = (opt: OccSymbol): string => `${opt.expiration}/${opt.optionType}`;
  const touchedBuckets = new Map<string, OccSymbol>();
  for (const ch of changes.values()) {
    touchedBuckets.set(bucketKey(ch.option), ch.option);
  }
  const openedBuckets = new Set<string>();
  for (const leg of resolvedLegs) {
    if (leg.positionIntent === 'buy_to_open' || leg.positionIntent === 'sell_to_open') {
      const ch = changes.get(leg.symbol);
      if (ch !== undefined) {
        openedBuckets.add(bucketKey(ch.option));
      }
    }
  }

  for (const [bKey, sampleOpt] of touchedBuckets) {
    let bLong = 0n;
    let bShort = 0n;
    for (const pos of beforeMap.values()) {
      if (bucketKey(pos.option) !== bKey) continue;
      if (pos.qty > 0n) bLong += pos.qty;
      else bShort -= pos.qty;
    }
    let aLong = 0n;
    let aShort = 0n;
    for (const pos of afterMap.values()) {
      if (bucketKey(pos.option) !== bKey) continue;
      if (pos.qty > 0n) aLong += pos.qty;
      else aShort -= pos.qty;
    }
    const uncoveredAfter = aShort - aLong;
    if (openedBuckets.has(bKey) && uncoveredAfter > 0n) {
      return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
    }
    if (uncoveredAfter > 0n) {
      if (sampleOpt.optionType === 'C' || uncoveredAfter > bShort - bLong || aLong < bLong) {
        return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
      }
    }
  }

  const riskCap = parseDecimalToMicros(input.maxRiskPerTradePct);
  if (input.equityMicros <= 0n || riskCap === null || riskCap < 0n) {
    return { ok: false, reason: 'INVALID_ACCOUNT_RISK_INPUT' };
  }

  let collateralBeforeMicros = 0n;
  let collateralAfterMicros = 0n;
  let openedCollateralAfterMicros = 0n;
  for (const exp of [...touchedExpiries].sort()) {
    const bList = [...beforeMap.values()].filter((p) => p.option.expiration === exp);
    const aList = [...afterMap.values()].filter((p) => p.option.expiration === exp);
    const pBefore = evaluateExpirationPayoff(bList, 0n);
    const pAfter = evaluateExpirationPayoff(aList, 0n);
    if (pAfter === null) {
      return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
    }
    collateralBeforeMicros += pBefore === null ? 0n : pBefore.maxLossMicros;
    collateralAfterMicros += pAfter.maxLossMicros;
    if (openedExpiries.has(exp)) {
      openedCollateralAfterMicros += pAfter.maxLossMicros;
    }
  }

  const premiumPerShareMicros = input.limitPriceAbsMicros * BigInt(input.qty);
  const netRollCashPerShareMicros =
    input.priceType === 'CREDIT' ? premiumPerShareMicros : -premiumPerShareMicros;
  const netRollCashTotalMicros = netRollCashPerShareMicros * 100n;

  const rawMarginalBp = collateralAfterMicros - collateralBeforeMicros - netRollCashTotalMicros;
  const marginalBpConsumedMicros = rawMarginalBp > 0n ? rawMarginalBp : 0n;
  const rawPostRollRisk = openedCollateralAfterMicros - netRollCashTotalMicros;
  const postRollRiskMicros = rawPostRollRisk > 0n ? rawPostRollRisk : 0n;

  let payoff: ExpirationPayoff | null;
  if (openedExpiries.size === 1) {
    const openedExp = [...openedExpiries][0];
    const openedList = [...afterMap.values()].filter((p) => p.option.expiration === openedExp);
    payoff = evaluateExpirationPayoff(openedList, netRollCashPerShareMicros);
    if (payoff === null) {
      return { ok: false, reason: 'NAKED_SHORT_OR_UNPROTECTED_WING' };
    }
  } else {
    payoff = {
      maxLossMicros: postRollRiskMicros,
      profitIndeterminate: true,
      maxProfitMicros: null,
      breakevens: [],
      zeroPayoffIntervals: [],
    };
  }

  if (marginalBpConsumedMicros > input.buyingPowerMicros) {
    return { ok: false, reason: 'INSUFFICIENT_BUYING_POWER' };
  }
  if (postRollRiskMicros * 100n * MICROS_PER_DOLLAR > riskCap * input.equityMicros) {
    return { ok: false, reason: 'MAX_RISK_PCT_EXCEEDED' };
  }

  const buyingPowerAfterMicros = input.buyingPowerMicros - marginalBpConsumedMicros;
  const riskPctOfEquity = percentOf(postRollRiskMicros, input.equityMicros);
  const warnings: RiskWarning[] = [];
  if (buyingPowerAfterMicros * 10n < input.equityMicros) {
    warnings.push('LOW_BP_BUFFER_LT_10PCT');
  }
  if (postRollRiskMicros * 100n > 2n * input.equityMicros) {
    warnings.push('RISK_ABOVE_2PCT_WARN');
  }
  if (input.comboPricing !== undefined) {
    const { naturalSigned, passiveSigned } = input.comboPricing;
    const spread = passiveSigned - naturalSigned;
    if (spread < 0n) return { ok: false, reason: 'INVALID_COMBO_PRICING' };
    const twiceMid = naturalSigned + passiveSigned;
    const twiceAbsMid = twiceMid < 0n ? -twiceMid : twiceMid;
    if (spread > 150_000n || 10n * spread > twiceAbsMid) {
      warnings.push('WIDE_COMBO_SPREAD_WARN');
    }
  }

  return { ok: true, resolvedLegs, payoff, buyingPowerAfterMicros, riskPctOfEquity, warnings };
}
