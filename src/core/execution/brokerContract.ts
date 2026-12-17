export type Micros = bigint;

export type BrokerVenue = 'LOCAL_SIM' | 'IBKR_PAPER' | 'IBKR_LIVE' | 'ALPACA_PAPER';

export type CanonicalOrderState =
  | 'PENDING_NEW'
  | 'PRE_SUBMITTED'
  | 'WORKING'
  | 'PARTIALLY_FILLED'
  | 'PENDING_REPLACE'
  | 'PENDING_CANCEL'
  | 'FILLED'
  | 'CANCELED'
  | 'REJECTED'
  | 'EXPIRED';

export type OrderTimeInForce = 'DAY' | 'GTC' | 'IOC' | 'GTD';

export type AssetClass = 'US_OPTION' | 'US_EQUITY';

export type ExerciseStyle = 'AMERICAN' | 'EUROPEAN' | 'EQUITY_SPOT';

export type SettlementType = 'PHYSICAL' | 'CASH';

export type SettlementTime = 'PM' | 'AM';

export type ExchangeFeeProfile = 'CONSERVATIVE_TAKER' | 'PRO_RATA_NEUTRAL' | 'PASSIVE_MAKER';

export type MatchingPolicy = 'CALIBRATED_COB' | 'STRICT_NATURAL';

export type RoutingAlgorithm = 'DIRECT_COB' | 'ADAPTIVE_PATIENT' | 'ADAPTIVE_URGENT' | 'LIMIT_WALKER';

export type BrokerErrorCode =
  | 'INSUFFICIENT_BUYING_POWER'
  | 'INSUFFICIENT_EXCESS_LIQUIDITY'
  | 'NON_STANDARD_OR_BINARY_CONTRACT'
  | 'INVALID_CONTRACT_SPEC'
  | 'INVALID_ORDER_INTENT'
  | 'INVALID_PRICE_TICK'
  | 'INVALID_TICK_SIZE'
  | 'CANCELED'
  | 'STALE_OR_MISSING_QUOTES'
  | 'LOCKED_OR_CROSSED_BOOK'
  | 'ONE_SIDED_NO_BID_SELL'
  | 'PRICE_CAP_EXCEEDED'
  | 'UNSUPPORTED_ORDER_STATE'
  | 'DUPLICATE_CLIENT_ORDER_ID'
  | 'ORDER_NOT_FOUND'
  | 'VENUE_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'INTERNAL_BROKER_ERROR';

export interface NormalizedBrokerError {
  readonly code: BrokerErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly venueCode?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AdditionalUnderlyingComponent {
  readonly ticker: string;
  readonly shares: number;
}

export interface ContractDescriptor {
  readonly symbol: string;
  readonly assetClass: AssetClass;
  readonly underlying: string;
  readonly expiration?: string;
  readonly optionType?: 'C' | 'P';
  readonly strikeMicros?: Micros;
  readonly multiplier: number;
  readonly minTickMicros: Micros;
  readonly exerciseStyle: ExerciseStyle;
  readonly settlementType: SettlementType;
  readonly settlementTime: SettlementTime;
  readonly isStandard: boolean;
  readonly isBinary?: boolean;
  readonly additionalUnderlyings?: readonly AdditionalUnderlyingComponent[];
  readonly ibkrConId?: number;
}

export interface NativeOrderCondition {
  readonly type: 'PRICE' | 'TIME' | 'MARGIN' | 'VOLUME';
  readonly conjunction: 'AND' | 'OR';
  readonly triggerMethod?: string;
  readonly symbol?: string;
  readonly value: string;
}

export interface RoutingPolicy {
  readonly matchingPolicy: MatchingPolicy;
  readonly algorithm: RoutingAlgorithm;
  readonly exchangeProfile: ExchangeFeeProfile;
  readonly comboTickMicros?: Micros;
  readonly maxSlippageMicros?: Micros;
}

export interface NormalizedOrderLeg {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly assetClass: AssetClass;
  readonly positionIntent: 'buy_to_open' | 'buy_to_close' | 'sell_to_open' | 'sell_to_close';
}

/**
 * Canonical normalized order intent supporting 1..4 legs.
 * Convention across all v2 execution modules: `limitNetDebitMicros > 0n` is a debit paid,
 * `< 0n` is a credit received, `0n` is even, quoted per contract-unit / share.
 */
export interface NormalizedOrderIntent {
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly venue: BrokerVenue;
  readonly strategyId?: string;
  readonly action: 'OPEN' | 'CLOSE' | 'REDUCE' | 'ROLL';
  readonly underlying: string;
  readonly qty: number;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly limitNetDebitMicros: Micros;
  readonly timeInForce: OrderTimeInForce;
  readonly expireAtUtcMs?: number;
  readonly ocaGroupId?: string;
  readonly nativeConditions?: readonly NativeOrderCondition[];
  readonly routingPolicy: RoutingPolicy;
  readonly submittedAtUtcMs: number;
}

/**
 * Canonical position snapshot supporting both OPRA options (`US_OPTION`) and
 * assigned/collateral shares (`US_EQUITY`).
 */
export interface BrokerPositionSnapshot {
  readonly positionId?: string;
  readonly symbol: string;
  readonly assetClass: AssetClass;
  readonly underlying: string;
  readonly signedQty: bigint;
  readonly multiplier: number;
  readonly avgNetDebitPerUnitMicros: Micros;
  readonly marketValueMicros: Micros | null;
  readonly unrealizedPnlMicros: Micros | null;
  readonly expiration?: string;
  readonly optionType?: 'C' | 'P';
  readonly strikeMicros?: Micros;
  readonly exerciseStyle?: ExerciseStyle;
  readonly isStandard: boolean;
}

export interface BrokerAccountSnapshot {
  readonly venue: BrokerVenue;
  readonly accountId: string;
  readonly asOfUtcMs: number;
  readonly cashBalanceMicros: Micros;
  readonly netLiquidationMicros: Micros;
  readonly equityWithLoanMicros: Micros;
  readonly initialMarginReqMicros: Micros;
  readonly maintenanceMarginReqMicros: Micros;
  readonly openOrderReserveMicros: Micros;
  readonly availableFundsMicros: Micros;
  readonly excessLiquidityMicros: Micros;
  readonly intradayMarginDeficitMicros: Micros;
  readonly marginCallActive: boolean;
}

export interface WhatIfMarginPreview {
  readonly ok: boolean;
  readonly strategyKind: string;
  readonly initMarginChangeMicros: Micros;
  readonly maintMarginChangeMicros: Micros;
  readonly cashBalanceAfterMicros: Micros;
  readonly equityWithLoanAfterMicros: Micros;
  readonly initialMarginReqAfterMicros: Micros;
  readonly maintenanceMarginReqAfterMicros: Micros;
  readonly availableFundsAfterMicros: Micros;
  readonly excessLiquidityAfterMicros: Micros;
  readonly intradayMarginDeficitAfterMicros: Micros;
  readonly commissionEstimateMicros: Micros;
  readonly rejectCode?: BrokerErrorCode;
  readonly rejectReason?: string;
}

export interface FeeBreakdownMicros {
  readonly commissionBaseMicros: Micros;
  readonly exchangeFeeMicros: Micros;
  readonly occFeeMicros: Micros;
  readonly orfFeeMicros: Micros;
  readonly catFeeMicros: Micros;
  readonly tafFeeMicros: Micros;
  readonly sec31FeeMicros: Micros;
  readonly regulatoryFeeMicros: Micros;
  readonly totalFeeMicros: Micros;
  readonly appliedPerLegMinFloorMicros?: readonly Micros[];
}

export interface BrokerExecutionLegFill {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly filledQty: number;
  readonly fillPriceMicros: Micros;
  readonly feeBreakdown: FeeBreakdownMicros;
}

export interface BrokerExecutionFill {
  readonly executionId: string;
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly venue: BrokerVenue;
  readonly occurredAtUtcMs: number;
  readonly filledQty: number;
  readonly fillNetDebitMicros: Micros;
  readonly fees: FeeBreakdownMicros;
  readonly legFills: readonly BrokerExecutionLegFill[];
}

export interface BrokerOrderStatusResult {
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly venueOrderId: string | null;
  readonly venue: BrokerVenue;
  readonly state: CanonicalOrderState;
  readonly qty: number;
  readonly filledQty: number;
  readonly remainingQty: number;
  readonly avgFillNetDebitMicros: Micros | null;
  readonly revision: number;
  readonly updatedAtUtcMs: number;
  readonly error?: NormalizedBrokerError;
}

export interface ExecutionBroker {
  readonly venue: BrokerVenue;
  getAccount(): Promise<BrokerAccountSnapshot>;
  listPositions(): Promise<readonly BrokerPositionSnapshot[]>;
  whatIfMargin(intent: NormalizedOrderIntent): Promise<WhatIfMarginPreview>;
  submitOrder(intent: NormalizedOrderIntent): Promise<BrokerOrderStatusResult>;
  replaceOrder(
    orderId: string,
    patch: { readonly limitNetDebitMicros?: Micros; readonly qty?: number },
  ): Promise<BrokerOrderStatusResult>;
  cancelOrder(orderId: string): Promise<BrokerOrderStatusResult>;
  getOrderStatus(orderId: string): Promise<BrokerOrderStatusResult>;
}

/**
 * Pure closed-trade P&L identity under NetDebitMicros convention (`> 0` debit paid, `< 0` credit received):
 * `PnL_per_unit = -(openNetDebitPerUnitMicros + closeNetDebitPerUnitMicros)`.
 */
export function computeClosedNetDebitPnlPerUnitMicros(
  openNetDebitPerUnitMicros: Micros,
  closeNetDebitPerUnitMicros: Micros,
): Micros {
  return -(openNetDebitPerUnitMicros + closeNetDebitPerUnitMicros);
}

/**
 * Exact contract-scaled closed-trade P&L in Micros before or after explicit fees.
 */
export function computeClosedNetDebitPnlMicros(
  openNetDebitPerUnitMicros: Micros,
  closeNetDebitPerUnitMicros: Micros,
  multiplier: number,
  closedQty: number,
  totalFeesMicros: Micros = 0n,
): Micros {
  if (!Number.isSafeInteger(multiplier) || multiplier <= 0) {
    throw new RangeError('INVALID_MULTIPLIER');
  }
  if (!Number.isSafeInteger(closedQty) || closedQty <= 0) {
    throw new RangeError('INVALID_CLOSED_QTY');
  }
  const grossPnl =
    computeClosedNetDebitPnlPerUnitMicros(openNetDebitPerUnitMicros, closeNetDebitPerUnitMicros) *
    BigInt(multiplier) *
    BigInt(closedQty);
  return grossPnl - totalFeesMicros;
}
