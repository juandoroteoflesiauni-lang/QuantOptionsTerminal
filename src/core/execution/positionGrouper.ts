import { formatMicrosToDecimal, parseDecimalToMicros } from './decimalMicros.js';
import { parseOccSymbol } from './occ.js';
import type { OccSymbol } from './occ.js';
import { isLegSide } from './types.js';
import type { CollateralPositionViewDto, ComboPositionViewDto, LegIntentInput, LegSide,
  StrategyType, UngroupedOptionPositionDto } from './types.js';

export type BrokerPositionInput = CollateralPositionViewDto | Omit<UngroupedOptionPositionDto, 'warning'>;

export interface LedgerComboInput {
  readonly strategyId: string;
  readonly strategyType: StrategyType;
  readonly openQty: number;
  readonly legs: readonly LegIntentInput[];
  readonly entryNetPriceSigned: string | null;
  readonly label?: string | null;
}

export interface GroupedPositions {
  readonly combos: readonly ComboPositionViewDto[];
  readonly collateral: readonly CollateralPositionViewDto[];
  readonly ungroupedOptions: readonly UngroupedOptionPositionDto[];
}

interface OptionLot {
  readonly option: OccSymbol;
  readonly basis: bigint | null;
  qty: number;
}

interface Allocation {
  readonly lot: OptionLot;
  readonly side: LegSide;
  readonly ratioQty: number;
}

interface Vertical {
  readonly long: OptionLot;
  readonly short: OptionLot;
  readonly width: bigint;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareMicros(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function expiryGroup(option: OccSymbol): string {
  return [option.underlying, option.expiration].join('/');
}

function canonicalMicros(raw: string | null, allowNegative: boolean): bigint | null {
  if (raw === null) return null;
  const value = parseDecimalToMicros(raw);
  if (value === null || (!allowNegative && value < 0n)) throw new RangeError('INVALID_POSITION_PRICE');
  return value;
}

function toDecimal(value: bigint | null): string | null {
  return value === null ? null : formatMicrosToDecimal(value);
}

import { definedTimeSpread } from './riskGate.js';

function matchLedger(input: LedgerComboInput, lots: ReadonlyMap<string, OptionLot>): Allocation[] | null {
  if (!Number.isSafeInteger(input.openQty) || input.openQty < 1 || input.legs.length < 2 || input.legs.length > 4) {
    return null;
  }
  const allocations: Allocation[] = [];
  const seen = new Set<string>();
  const expirations = new Set<string>();
  for (const leg of input.legs) {
    const option = parseOccSymbol(leg.symbol);
    if (option === null || seen.has(option.compactSymbol) || !Number.isSafeInteger(leg.ratioQty)
        || leg.ratioQty < 1 || !isLegSide(leg.side)) return null;
    const lot = lots.get(option.compactSymbol);
    if (lot === undefined) return null;
    const available = leg.side === 'buy' ? lot.qty : -lot.qty;
    const needed = input.openQty * leg.ratioQty;
    if (!Number.isSafeInteger(needed) || available < needed) return null;
    seen.add(option.compactSymbol);
    expirations.add(expiryGroup(option));
    allocations.push({ lot, side: leg.side, ratioQty: leg.ratioQty });
  }
  return expirations.size === 1 || (input.strategyType === 'CUSTOM_DEFINED' && definedTimeSpread(input.legs) !== null) ? allocations : null;
}

function candidateVerticals(lots: readonly OptionLot[], optionType: 'P' | 'C'): Vertical[] {
  const eligible = lots.filter(lot => lot.option.optionType === optionType);
  const longs = eligible.filter(lot => lot.qty > 0);
  const pairs: Vertical[] = [];
  for (const short of eligible.filter(lot => lot.qty < 0)) {
    for (const long of longs) {
      const delta = short.option.strikeMicros - long.option.strikeMicros;
      if (delta !== 0n) pairs.push({ long, short, width: delta < 0n ? -delta : delta });
    }
  }
  return pairs.sort((a, b) => compareMicros(a.short.option.strikeMicros, b.short.option.strikeMicros)
    || compareMicros(a.width, b.width) || compareMicros(a.long.option.strikeMicros, b.long.option.strikeMicros));
}

function applyAllocation(qty: number, allocations: readonly Allocation[]): LegIntentInput[] {
  return allocations.map(({ lot, side, ratioQty }) => {
    lot.qty += (side === 'buy' ? -1 : 1) * qty * ratioQty;
    return { symbol: lot.option.compactSymbol, side, ratioQty };
  });
}

function heuristicStrategyId(legs: readonly LegIntentInput[], usedIds: Set<string>): string {
  // FNV-1a over the canonical ASCII legs gives a stable ID that fits a broker order ID.
  let fingerprint = 0xcbf29ce484222325n;
  const identity = legs.map(leg => [leg.side, leg.symbol].join('-')).join('_');
  for (let i = 0; i < identity.length; i++) {
    fingerprint = BigInt.asUintN(64, (fingerprint ^ BigInt(identity.charCodeAt(i))) * 0x100000001b3n);
  }
  // A ledger entry may already own this ID after adopting part of a heuristic position.
  for (;;) {
    const id = 'h-' + fingerprint.toString(16).padStart(16, '0');
    if (!usedIds.has(id)) {
      usedIds.add(id);
      return id;
    }
    fingerprint = BigInt.asUintN(64, fingerprint + 1n);
  }
}

function buildHeuristic(
  strategyType: StrategyType, qty: number, first: Allocation, rest: readonly Allocation[], usedIds: Set<string>,
): ComboPositionViewDto {
  const allocations = [first, ...rest];
  const { underlying, expiration } = first.lot.option;
  let entry: bigint | null = 0n;
  for (const { lot, side, ratioQty } of allocations) {
    if (lot.basis === null) {
      entry = null;
      break;
    }
    entry += lot.basis * BigInt(side === 'buy' ? -ratioQty : ratioQty);
  }
  const legs = applyAllocation(qty, allocations);
  const strategyId = heuristicStrategyId(legs, usedIds);
  return { strategyId, source: 'HEURISTIC', strategyType, underlying, expiration,
    openQty: qty, legs, entryNetPriceSigned: toDecimal(entry) };
}

function groupExpiry(lots: readonly OptionLot[], usedIds: Set<string>): ComboPositionViewDto[] {
  const combos: ComboPositionViewDto[] = [];
  const puts = candidateVerticals(lots, 'P');
  const calls = candidateVerticals(lots, 'C');
  for (const put of puts) {
    if (put.long.option.strikeMicros >= put.short.option.strikeMicros) continue;
    for (const call of calls) {
      if (put.short.option.strikeMicros >= call.short.option.strikeMicros
          || call.short.option.strikeMicros >= call.long.option.strikeMicros) continue;
      const qty = Math.min(put.long.qty, -put.short.qty, -call.short.qty, call.long.qty);
      if (qty > 0) {
        combos.push(buildHeuristic('IRON_CONDOR', qty, { lot: put.long, side: 'buy', ratioQty: 1 }, [
          { lot: put.short, side: 'sell', ratioQty: 1 },
          { lot: call.short, side: 'sell', ratioQty: 1 },
          { lot: call.long, side: 'buy', ratioQty: 1 },
        ], usedIds));
      }
    }
  }
  for (const { long, short } of [...puts, ...calls]) {
    const qty = Math.min(long.qty, -short.qty);
    if (qty <= 0) continue;
    const lowerLong = long.option.strikeMicros < short.option.strikeMicros;
    const strategyType = long.option.optionType === 'P'
      ? (lowerLong ? 'BULL_PUT_CREDIT' : 'BEAR_PUT_DEBIT')
      : (lowerLong ? 'BULL_CALL_DEBIT' : 'BEAR_CALL_CREDIT');
    combos.push(buildHeuristic(strategyType, qty, { lot: long, side: 'buy', ratioQty: 1 },
      [{ lot: short, side: 'sell', ratioQty: 1 }], usedIds));
  }
  return combos;
}

export function groupOptionPositions(
  positions: readonly BrokerPositionInput[], ledger: readonly LedgerComboInput[],
): GroupedPositions {
  const collateral: CollateralPositionViewDto[] = [];
  const ungroupedOptions: UngroupedOptionPositionDto[] = [];
  const combos: ComboPositionViewDto[] = [];
  const lots = new Map<string, OptionLot>();
  const expiryGroups = new Map<string, OptionLot[]>();

  for (const position of positions) {
    const basis = canonicalMicros(position.averageEntryPrice, false);
    if (position.assetClass === 'us_equity') {
      if (!/^[+-]?[0-9]+(?:\.[0-9]+)?(?![\s\S])/.test(position.signedQty)) {
        throw new RangeError('INVALID_POSITION_QTY');
      }
      if (/^[+-]?0+(?:\.0+)?(?![\s\S])/.test(position.signedQty)) continue;
      const marketValue = position.marketValue;
      collateral.push({ ...position, averageEntryPrice: toDecimal(basis),
        ...(marketValue !== undefined ? { marketValue: toDecimal(canonicalMicros(marketValue, true)) } : {}) });
      continue;
    }
    if (!Number.isSafeInteger(position.signedQty)) throw new RangeError('INVALID_POSITION_QTY');
    if (position.signedQty === 0) continue;
    const option = parseOccSymbol(position.symbol);
    if (option === null) {
      ungroupedOptions.push({ ...position, averageEntryPrice: toDecimal(basis), warning: 'NAKED_OR_UNGROUPED_LEG' });
      continue;
    }
    if (lots.has(option.compactSymbol)) throw new RangeError('DUPLICATE_OPTION_POSITION');
    const lot = { option, basis, qty: position.signedQty };
    lots.set(option.compactSymbol, lot);
    const key = expiryGroup(option);
    const group = expiryGroups.get(key);
    if (group === undefined) expiryGroups.set(key, [lot]);
    else group.push(lot);
  }

  const seenStrategies = new Set<string>();
  for (const input of [...ledger].sort((a, b) => compareText(a.strategyId, b.strategyId))) {
    if (input.strategyId.trim() === '') throw new RangeError('INVALID_LEDGER_STRATEGY_ID');
    if (seenStrategies.has(input.strategyId)) throw new RangeError('DUPLICATE_LEDGER_STRATEGY_ID');
    seenStrategies.add(input.strategyId);
    const allocations = matchLedger(input, lots);
    const first = allocations?.[0];
    if (allocations === null || first === undefined) continue;
    const { underlying } = first.lot.option;
    const expiration = allocations.reduce((date, a) => a.lot.option.expiration < date ? a.lot.option.expiration : date,
      first.lot.option.expiration);
    const entryNetPriceSigned = toDecimal(canonicalMicros(input.entryNetPriceSigned, true));
    const legs = applyAllocation(input.openQty, allocations);
    combos.push({ strategyId: input.strategyId, strategyType: input.strategyType, source: 'LEDGER',
      openQty: input.openQty, underlying, expiration, legs, entryNetPriceSigned,
      ...(input.label !== undefined ? { label: input.label } : {}) });
  }

  for (const [, group] of [...expiryGroups].sort(([a], [b]) => compareText(a, b))) {
    combos.push(...groupExpiry(group, seenStrategies));
  }
  for (const lot of lots.values()) {
    if (lot.qty === 0) continue;
    ungroupedOptions.push({ assetClass: 'us_option', symbol: lot.option.compactSymbol, signedQty: lot.qty,
      averageEntryPrice: toDecimal(lot.basis), warning: 'NAKED_OR_UNGROUPED_LEG' });
  }
  return { combos, collateral: collateral.sort((a, b) => compareText(a.symbol, b.symbol)),
    ungroupedOptions: ungroupedOptions.sort((a, b) => compareText(a.symbol, b.symbol)) };
}
