import { formatMicrosToDecimal, gcdPositiveInts, parsePositiveDecimalToMicros } from './decimalMicros.js';
import { parseOccSymbol } from './occ.js';
import { isLegSide, isOrderAction, isPriceType } from './types.js';
import type { EnvMode, LegIntentInput, LegSide, OrderAction, PositionIntent, PriceType, ResolvedLegDto } from './types.js';

export interface ClientOrderIdInput {
  readonly env: EnvMode;
  readonly strategyId: string;
  readonly action: OrderAction;
  readonly nonce: string;
}

export type SerializeAlpacaMlegInput = ClientOrderIdInput & {
  readonly qty: number;
  readonly legs: readonly ResolvedLegDto[];
} & (
  | { readonly type: 'limit'; readonly priceType: PriceType; readonly limitPriceAbs: string }
  | { readonly type: 'market'; readonly emergencyMarketOverride?: boolean }
);

export interface AlpacaMlegOrder {
  readonly order_class: 'mleg';
  readonly type: 'limit' | 'market';
  readonly time_in_force: 'day';
  readonly qty: string;
  readonly limit_price?: string;
  readonly client_order_id: string;
  readonly legs: readonly {
    readonly symbol: string;
    readonly ratio_qty: string;
    readonly side: LegSide;
    readonly position_intent: PositionIntent;
  }[];
}

export type AlpacaMlegValidationError = 'INVALID_LEG_COUNT' | 'INVALID_ORDER_QTY' | 'INVALID_OCC_SYMBOL'
  | 'DUPLICATE_OCC_SYMBOL' | 'INVALID_RATIO_QTY' | 'NON_COPRIME_RATIO_QTY' | 'INVALID_POSITION_INTENT'
  | 'MARKET_ORDER_REQUIRES_EMERGENCY_OVERRIDE' | 'INVALID_CLIENT_ORDER_ID' | 'INVALID_LIMIT_PRICE'
  | 'INVALID_ORDER_TYPE' | 'INVALID_PRICE_TYPE';

function isClientIdPart(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+(?![\s\S])/.test(value);
}

export function buildDeterministicClientOrderId(input: ClientOrderIdInput): string {
  const { env, strategyId, action, nonce } = input;
  if (!isClientIdPart(strategyId) || !isClientIdPart(nonce)
      || !isOrderAction(action) || !['PAPER', 'LIVE'].includes(env)) {
    throw new RangeError('INVALID_CLIENT_ORDER_ID');
  }
  const id = ['qot', env, strategyId, action, nonce].join('_');
  // An action delimiter inside the composite key could alias another order.
  const actionDelimiters = [...[strategyId, action, nonce].join('_').matchAll(/(?=_(?:OPEN|CLOSE|REDUCE|ROLL)_)/g)];
  if (id.length > 48 || actionDelimiters.length !== 1) {
    throw new RangeError('INVALID_CLIENT_ORDER_ID');
  }
  return id;
}

export function normalizeCoprimeLegRatios(
  qty: number, legs: readonly LegIntentInput[],
): { readonly qty: number; readonly legs: readonly LegIntentInput[] } | null {
  const divisor = gcdPositiveInts(legs.map(leg => leg.ratioQty));
  if (divisor === 0 || !Number.isSafeInteger(qty) || qty < 1) return null;
  const normalizedQty = qty * divisor;
  if (!Number.isSafeInteger(normalizedQty)) return null;
  return { qty: normalizedQty, legs: legs.map(leg => ({ ...leg, ratioQty: leg.ratioQty / divisor })) };
}

export function serializeAlpacaMlegOrder(
  input: SerializeAlpacaMlegInput,
): AlpacaMlegOrder {
  if (input.legs.length < 2 || input.legs.length > 4) {
    throw new RangeError('INVALID_LEG_COUNT' satisfies AlpacaMlegValidationError);
  }
  if (!Number.isSafeInteger(input.qty) || input.qty < 1) {
    throw new RangeError('INVALID_ORDER_QTY' satisfies AlpacaMlegValidationError);
  }
  const seen = new Set<string>();
  const legs = input.legs.map(leg => {
    const symbol = parseOccSymbol(leg.symbol);
    if (symbol === null) throw new RangeError('INVALID_OCC_SYMBOL' satisfies AlpacaMlegValidationError);
    if (seen.has(symbol.compactSymbol)) {
      throw new RangeError('DUPLICATE_OCC_SYMBOL' satisfies AlpacaMlegValidationError);
    }
    seen.add(symbol.compactSymbol);
    return { symbol: symbol.compactSymbol, ratio_qty: String(leg.ratioQty),
      side: leg.side, position_intent: leg.positionIntent };
  });
  const divisor = gcdPositiveInts(input.legs.map(leg => leg.ratioQty));
  if (divisor === 0) throw new RangeError('INVALID_RATIO_QTY' satisfies AlpacaMlegValidationError);
  if (divisor !== 1) throw new RangeError('NON_COPRIME_RATIO_QTY' satisfies AlpacaMlegValidationError);
  if (input.action === 'ROLL') {
    throw new RangeError('INVALID_POSITION_INTENT' satisfies AlpacaMlegValidationError);
  }
  const intentSuffix = input.action === 'OPEN' ? '_to_open' : '_to_close';
  if (legs.some(leg => leg.position_intent !== leg.side + intentSuffix
      || !isLegSide(leg.side))) {
    throw new RangeError('INVALID_POSITION_INTENT' satisfies AlpacaMlegValidationError);
  }
  if (!['limit', 'market'].includes(input.type)) {
    throw new RangeError('INVALID_ORDER_TYPE' satisfies AlpacaMlegValidationError);
  }
  if (input.type === 'market' && input.emergencyMarketOverride !== true) {
    throw new RangeError('MARKET_ORDER_REQUIRES_EMERGENCY_OVERRIDE' satisfies AlpacaMlegValidationError);
  }
  const order: AlpacaMlegOrder = {
    order_class: 'mleg', type: input.type, time_in_force: 'day',
    qty: String(input.qty), client_order_id: buildDeterministicClientOrderId(input), legs,
  };
  if (input.type === 'market') return order;
  if (!isPriceType(input.priceType)) throw new RangeError('INVALID_PRICE_TYPE' satisfies AlpacaMlegValidationError);
  const price = parsePositiveDecimalToMicros(input.limitPriceAbs);
  if (price === null) throw new RangeError('INVALID_LIMIT_PRICE' satisfies AlpacaMlegValidationError);
  return { ...order, limit_price: formatMicrosToDecimal(input.priceType === 'CREDIT' ? -price : price) };
}
