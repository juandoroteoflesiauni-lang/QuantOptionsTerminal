import type { BrokerVenue } from './brokerContract.js';

export type EnvMode = 'PAPER' | 'LIVE';
export type StrategyType = 'BULL_PUT_CREDIT' | 'BEAR_CALL_CREDIT' | 'BULL_CALL_DEBIT'
  | 'BEAR_PUT_DEBIT' | 'IRON_CONDOR' | 'CUSTOM_DEFINED';
export type PriceType = 'DEBIT' | 'CREDIT';
export type LegacyOrderAction = 'OPEN' | 'CLOSE' | 'REDUCE';
export type OrderAction = LegacyOrderAction | 'ROLL';
export type LegSide = 'buy' | 'sell';
export type PositionIntent = 'buy_to_open' | 'buy_to_close' | 'sell_to_open' | 'sell_to_close';
export type RuleMode = 'ALERT_ONLY' | 'SEMI_AUTO' | 'AUTO_EXEC';
export type LegQuoteSource = 'TRADIER_OPRA' | 'MASSIVE_OPRA';
export type DecimalString = string;

export function isLegSide(raw: unknown): raw is LegSide {
  return raw === 'buy' || raw === 'sell';
}

export function isPriceType(raw: unknown): raw is PriceType {
  return raw === 'DEBIT' || raw === 'CREDIT';
}

export function isOrderAction(raw: unknown): raw is OrderAction {
  return raw === 'OPEN' || raw === 'CLOSE' || raw === 'REDUCE' || raw === 'ROLL';
}

export interface ExecutionContextSnapshot {
  readonly spot: DecimalString | null;
  readonly gammaRegime: string | null;
  readonly zeroGamma: DecimalString | null;
  readonly callWall: DecimalString | null;
  readonly putWall: DecimalString | null;
  readonly sma200_1h: DecimalString | null;
  readonly dr1VrpSpreadPts: DecimalString | null;
  readonly v22VrpRegime: string | null;
  readonly v22Sigma2dPct: DecimalString | null;
}

export interface LegIntentInput {
  readonly symbol: string;
  readonly side: LegSide;
  readonly ratioQty: number;
}

export interface LimitWalkerConfigDto {
  readonly enabled: boolean;
  readonly startAt: 'MID' | 'CUSTOM';
  readonly stepSize: DecimalString;
  readonly intervalSeconds: number;
  readonly maxConcessionFromStart: DecimalString;
  readonly hardPriceCapAbs: DecimalString;
  readonly cancelOnCap?: boolean;
  readonly splitFallbackQty?: number | null;
}

export interface StagedExitRuleDto {
  readonly ruleId?: string;
  readonly ocaGroupId?: string | null;
  readonly enabled?: boolean;
  readonly mode: RuleMode;
  readonly autoExecConfirmedAtUtcMs?: number | null;
  readonly ruleKind: 'BRACKET' | 'TRAILING_TP' | 'SPOT_TRIGGER';
  readonly triggerMode: 'TICK_SPOT' | 'BAR_CLOSE' | 'COMBO_MARK';
  readonly ruleQty?: number | null;
  readonly tpCloseDebitAbs?: DecimalString | null;
  readonly slCloseDebitAbs?: DecimalString | null;
  readonly tpCloseNetDebit?: DecimalString | null;
  readonly slCloseNetDebit?: DecimalString | null;
  readonly activationProfitUsd?: DecimalString | null;
  readonly trailingOffsetUsd?: DecimalString | null;
  readonly trailingPctBps?: number | null;
  readonly debounceMs?: number;
  readonly hysteresisBps?: number;
  readonly structural?: {
    readonly timeframe?: '1m' | '5m' | '15m' | '1h' | null;
    readonly anchor: 'ZERO_GAMMA' | 'PUT_WALL' | 'CALL_WALL' | 'SMA_200' | 'SHORT_STRIKE';
    readonly direction: 'ABOVE' | 'BELOW';
    readonly level?: DecimalString | null;
  } | null;
  readonly walkerConfig?: LimitWalkerConfigDto | null;
}

export interface OrderIntentRequestDto {
  readonly env: EnvMode;
  readonly action: OrderAction;
  readonly strategyId?: string | null;
  readonly strategyType: StrategyType;
  readonly underlying: string;
  readonly qty: number;
  readonly legs: readonly LegIntentInput[];
  readonly priceType: PriceType;
  readonly limitPriceAbs: DecimalString;
  readonly timeInForce?: 'DAY' | 'GTC' | 'IOC' | 'GTD';
  readonly expireAtUtcMs?: number | null;
  readonly ocaGroupId?: string | null;
  readonly walkerConfig?: LimitWalkerConfigDto | null;
  readonly contextSnapshot?: ExecutionContextSnapshot | null;
  readonly stagedExitRule?: StagedExitRuleDto | null;
  readonly stagedExitRules?: readonly StagedExitRuleDto[] | null;
}

export interface ResolvedLegDto extends LegIntentInput {
  readonly positionIntent: PositionIntent;
  readonly quoteSource?: LegQuoteSource;
  readonly bid?: DecimalString | null;
  readonly ask?: DecimalString | null;
  readonly quoteQuality?: string | null;
  readonly bidSize?: number | null;
  readonly askSize?: number | null;
}

export type OrderQueueStateDto =
  | 'QUEUED_LATENCY'
  | 'AWAITING_WS_ACTIVITY'
  | 'NBBO_UNAVAILABLE'
  | 'STRICT_NATURAL_WAITING'
  | 'COB_EVALUATED'
  | 'COB_COOLDOWN';

export interface CobTelemetryDto {
  readonly alpha: number | null;
  readonly alphaEff: number | null;
  readonly x0: number | null;
  readonly pFill: number | null;
  readonly qAvail: number | null;
  readonly attemptCount: number | null;
  readonly revision: number;
  readonly queueState: OrderQueueStateDto;
  readonly matchingPolicy: 'CALIBRATED_COB' | 'STRICT_NATURAL';
  readonly updatedAtUtcMs: number;
}

export interface VenueCapabilitiesDto {
  readonly localSim: boolean;
  readonly alpacaPaper: boolean;
  readonly alpacaLive: boolean;
  readonly ibkrPaper: boolean;
  readonly ibkrLive: boolean;
}

export interface LotEfficiencyDto {
  readonly lots1RoundTripFeeUsd: DecimalString;
  readonly lots2PerLotRoundTripFeeUsd: DecimalString;
  readonly lots1PctOfCredit: number | null;
  readonly lots2PctOfCredit: number | null;
  readonly warnAbove12Pct: boolean;
}

export type RiskWarning = 'LOW_BP_BUFFER_LT_10PCT' | 'RISK_ABOVE_2PCT_WARN' | 'WIDE_COMBO_SPREAD_WARN';

export interface DryRunPreviewResponseDto {
  readonly env: EnvMode;
  readonly action: OrderAction;
  readonly strategyId: string | null;
  readonly resolvedLegs: readonly ResolvedLegDto[];
  readonly qty: number;
  readonly priceType: PriceType;
  readonly limitPriceAbs: DecimalString;
  readonly maxLoss: DecimalString | null;
  readonly maxProfit: DecimalString | null;
  readonly unlimitedProfit: boolean;
  readonly breakevens: readonly DecimalString[];
  readonly buyingPowerAfter: DecimalString | null;
  readonly riskPctOfEquity: number | null;
  readonly warnings: readonly RiskWarning[];
  readonly errors: readonly string[];
  readonly isValid: boolean;
  readonly previewToken: string | null;
  readonly expiresAtUtcMs: number | null;
  readonly stagedExitRulesCount?: number;
}

export interface ComboPositionViewDto {
  readonly strategyId: string;
  readonly source: 'LEDGER' | 'HEURISTIC';
  readonly strategyType: StrategyType;
  readonly underlying: string;
  readonly expiration: string;
  readonly openQty: number;
  readonly legs: readonly LegIntentInput[];
  /** Entry cash flow per share, positive for a credit. */
  readonly entryNetPriceSigned: DecimalString | null;
  readonly label?: string | null;
  readonly currentMidCloseDebit?: DecimalString | null;
  readonly currentNaturalCloseDebit?: DecimalString | null;
  readonly unrealizedPnlMid?: DecimalString | null;
  readonly unrealizedPnlNatural?: DecimalString | null;
  readonly creditCapturedPct?: number | null;
}

export interface CollateralPositionViewDto {
  readonly assetClass: 'us_equity';
  readonly symbol: string;
  readonly signedQty: DecimalString;
  readonly averageEntryPrice: DecimalString | null;
  readonly marketValue?: DecimalString | null;
}

export interface UngroupedOptionPositionDto {
  readonly assetClass: 'us_option';
  readonly symbol: string;
  readonly signedQty: number;
  readonly averageEntryPrice: DecimalString | null;
  readonly warning: 'NAKED_OR_UNGROUPED_LEG';
}

export interface SyntheticRuleDto {
  readonly ruleId: string;
  readonly env: EnvMode;
  readonly strategyId: string;
  readonly mode: RuleMode;
  readonly enabled: boolean;
  readonly tpCloseDebitAbs: DecimalString | null;
  readonly slCloseDebitAbs: DecimalString | null;
  readonly debounceSeconds: number;
  readonly structural: {
    readonly timeframe: '5m' | '15m' | '1h';
    readonly anchor: 'ZERO_GAMMA' | 'PUT_WALL' | 'CALL_WALL' | 'SMA_200' | 'SHORT_STRIKE';
    readonly direction: 'ABOVE' | 'BELOW';
  } | null;
  readonly autoExecConfirmedAtUtcMs: number | null;
}

interface ExecEventBase {
  readonly env: EnvMode;
  readonly occurredAtUtcMs: number;
}

export type ExecWsEventDto = ExecEventBase & (
  | { readonly type: 'order_update'; readonly orderId: string; readonly strategyId: string;
      readonly status: string; readonly filledQty: number; readonly avgFillPriceSigned: DecimalString | null }
  | { readonly type: 'walker_tick'; readonly orderId: string; readonly step: number;
      readonly currentLimitPriceAbs: DecimalString; readonly nextStepAtUtcMs: number | null;
      readonly deferredReason: string | null;
      readonly status?: 'INIT' | 'SUBMITTED' | 'WORKING' | 'WALKING' | 'PARTIALLY_FILLED' | 'FALLBACK_CANCELING'
        | 'FILLED' | 'MAX_CAP_REACHED' | 'CANCELED' | 'FAILED';
      readonly priceType?: PriceType; readonly startPriceAbs?: DecimalString; readonly hardPriceCapAbs?: DecimalString;
      readonly filledQty?: number; readonly totalQty?: number;
      readonly cobTelemetry?: CobTelemetryDto | null }
  | { readonly type: 'order_cob_tick'; readonly orderId: string; readonly cobTelemetry: CobTelemetryDto }
  | { readonly type: 'combo_pnl_tick'; readonly combo: ComboPositionViewDto }
  | { readonly type: 'rule_triggered'; readonly ruleId: string; readonly strategyId: string;
      readonly branch: 'TP' | 'SL' | 'STRUCTURAL'; readonly preview: DryRunPreviewResponseDto | null }
  | { readonly type: 'system_health'; readonly isSynchronized: boolean; readonly isLiveArmed: boolean;
      readonly isKillSwitchActive: boolean; readonly venue?: BrokerVenue;
      readonly venueCapabilities?: VenueCapabilitiesDto;
      readonly atomicRollSupported?: boolean }
);
