import type {
  BrokerVenue, CobTelemetryDto, CollateralPositionViewDto, ComboPositionViewDto, DryRunPreviewResponseDto, EnvMode,
  ExchangeFeeProfile, LegIntentInput, LegQuoteSource, LimitWalkerConfigDto, LotEfficiencyDto, MatchingPolicy,
  OrderIntentRequestDto, OrderTimeInForce, PriceType, RuleMode, SyntheticRuleDto, UngroupedOptionPositionDto,
  VenueCapabilitiesDto,
} from '../../../src/core/execution/index.js';

export interface ExecSimConfig {
  readonly initialCashUsd: string;
  readonly initialCashMicros: string;
  readonly matchingPolicy: MatchingPolicy;
  readonly exchangeProfile: ExchangeFeeProfile;
  readonly latencyMs: number;
  readonly seed: number;
  readonly allowLeaps: boolean;
  readonly enforceLegacyPdtUnder25k: boolean;
  readonly simulateIbkrAutoLiquidation: boolean;
  readonly allowOpeningWindowForTest: boolean;
}

export interface ExecRiskAlert {
  readonly alertId: string;
  readonly kind: 'PIN_RISK_CRITICAL' | 'EARLY_ASSIGNMENT_WARN' | 'EARLY_ASSIGNMENT_CRITICAL' | 'INTRADAY_MARGIN_DEFICIT';
  readonly severity: 'WARN' | 'CRITICAL';
  readonly underlying: string;
  readonly symbol?: string;
  readonly strategyId?: string;
  readonly message: string;
  readonly occurredAtUtcMs: number;
  readonly autoLiquidated?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ExecOratsQuota {
  readonly rateLimitLimit: number | null;
  readonly rateLimitRemaining: number | null;
  readonly monthlyQuotaLimit: number | null;
  readonly monthlyQuotaRemaining: number | null;
  readonly effectiveTier?: 'LIVE' | 'DELAYED' | null;
}

export interface ExecPortfolioGreeksPosition {
  readonly id: string;
  readonly assetClass: 'US_OPTION' | 'US_EQUITY';
  readonly symbol: string;
  readonly underlying: string;
  readonly signedQty: number;
  readonly multiplier: number;
  readonly status: 'OK' | 'UNAVAILABLE';
  readonly model: string;
  readonly deltaShares: number | null;
  readonly spyBetaWeightedDelta: number | null;
  readonly gammaDollarsPer1Pct: number | null;
  readonly thetaDollarsPerDay: number | null;
  readonly vegaDollarsPer1VolPt: number | null;
  readonly vannaDollarsPer1VolPt: number | null;
  readonly charmDollarsPerDay: number | null;
}

export interface ExecPortfolioGreeks {
  readonly env: EnvMode;
  readonly venue: BrokerVenue;
  readonly computedAtUtcMs: number;
  readonly spySpot: number | null;
  readonly coveredLegs: number;
  readonly totalLegs: number;
  readonly summaryStatus: 'EMPTY' | 'COMPLETE' | 'PARTIAL_OR_UNAVAILABLE';
  readonly units: Readonly<Record<string, string>>;
  readonly netDeltaShares: number | null;
  readonly spyBetaWeightedDelta: number | null;
  readonly netGammaDollarsPer1Pct: number | null;
  readonly netThetaDollarsPerDay: number | null;
  readonly netVegaDollarsPer1VolPt: number | null;
  readonly netVannaDollarsPer1VolPt: number | null;
  readonly netCharmDollarsPerDay: number | null;
  readonly positions: readonly ExecPortfolioGreeksPosition[];
}

export interface ExecFeeBreakdown {
  readonly commissionBaseUsd: string;
  readonly exchangeFeeUsd: string;
  readonly occFeeUsd: string;
  readonly orfFeeUsd: string;
  readonly catFeeUsd: string;
  readonly tafFeeUsd: string;
  readonly sec31FeeUsd: string;
  readonly regulatoryFeeUsd: string;
  readonly totalFeeUsd: string;
  readonly commissionBaseMicros: string;
  readonly totalFeeMicros: string;
}

export interface ExecWhatIfMargin {
  readonly ok: boolean;
  readonly strategyKind?: string;
  readonly initMarginChangeUsd?: string | null;
  readonly maintMarginChangeUsd?: string | null;
  readonly availableFundsAfterUsd?: string | null;
  readonly excessLiquidityAfterUsd?: string | null;
  readonly intradayMarginDeficitAfterUsd?: string | null;
  readonly rejectCode?: string;
  readonly rejectReason?: string;
}

export interface ExecPortfolioAnalytics {
  readonly env: EnvMode;
  readonly venue: BrokerVenue;
  readonly computedAtUtcMs: number;
  readonly mutedPositionIds: readonly string[];
  readonly spySpot: number | null;
  readonly riskBudget: {
    readonly netLiquidationUsd: string;
    readonly availableFundsUsd: string;
    readonly excessLiquidityUsd: string;
    readonly openDefinedRiskUsd: string | null;
    readonly openDefinedRiskPctOfNlv: number | null;
    readonly status: 'OK' | 'AMBER' | 'RED' | 'UNKNOWN';
    readonly spyBetaWeightedDelta: number | null;
    readonly betaDeltaNotionalUsd: number | null;
    readonly betaDeltaNotionalPctOfNlv: number | null;
    readonly byUnderlying: readonly {
      readonly underlying: string;
      readonly definedRiskUsd: string;
      readonly pctOfNlv: number | null;
      readonly count: number;
    }[];
    readonly byDteBucket: Readonly<Record<'0_2_DTE' | '3_7_DTE' | '8_21_DTE' | '22_PLUS_DTE', {
      readonly definedRiskUsd: string;
      readonly pctOfNlv: number | null;
      readonly count: number;
    }>>;
  };
  readonly stressMatrix: {
    readonly coverageStatus: 'COMPLETE' | 'PARTIAL' | 'EMPTY';
    readonly activePositionsCount: number;
    readonly coveredPositionsCount: number;
    readonly missingBetaSymbols: readonly string[];
    readonly missingIvSymbols: readonly string[];
    readonly worstTotalPnlUsd: number | null;
    readonly cells: readonly {
      readonly spyShockPct: number;
      readonly ivShockPts: number;
      readonly totalPnlUsd: number | null;
      readonly coveredPnlUsd: number | null;
      readonly excessLiquidityPostShockUsd: string;
      readonly excessLiquidityPostShockMicros: string;
      readonly intradayMarginDeficitUsd: string;
      readonly finra4210DeficitActive: boolean;
    }[];
  };
  readonly spyHedge: {
    readonly ok: boolean;
    readonly direction: 'BEARISH_SPY_SPREAD' | 'BULLISH_SPY_SPREAD';
    readonly referenceSpreadDeltaPerLot: number;
    readonly hedgeLots: number;
    readonly residualBetaDelta: number | null;
  };
  readonly thetaHarvest: readonly {
    readonly strategyId: string;
    readonly creditCapturedPct: number | null;
    readonly dteElapsedPct: number | null;
    readonly remainingNetGainUsd: string;
    readonly remainingRiskUsd: string;
    readonly remainingGainToRiskRatio: number | null;
    readonly dailyThetaPer1kRemainingRiskUsd: number | null;
    readonly signal: 'HARVEST_NOW' | 'WATCH_HARVEST' | 'HOLD';
    readonly reason: string;
  }[];
}

export interface ExecAccount {
  readonly env: EnvMode;
  readonly venue?: BrokerVenue;
  readonly venueCapabilities?: VenueCapabilitiesDto;
  readonly atomicRollSupported?: boolean;
  readonly equity: string | null;
  readonly cash?: string | null;
  readonly buyingPower: string | null;
  readonly openDefinedRiskUsd: string | null;
  readonly openDefinedRiskPct: number | null;
  readonly wsConnected: boolean;
  readonly netLiquidationUsd?: string | null;
  readonly equityWithLoanUsd?: string | null;
  readonly initialMarginReqUsd?: string | null;
  readonly maintenanceMarginReqUsd?: string | null;
  readonly openOrderReserveUsd?: string | null;
  readonly availableFundsUsd?: string | null;
  readonly excessLiquidityUsd?: string | null;
  readonly intradayMarginDeficitUsd?: string | null;
  readonly marginCallActive?: boolean;
  readonly simConfig?: ExecSimConfig | null;
  readonly riskAlerts?: readonly ExecRiskAlert[];
}

export interface ExecPositions {
  readonly env: EnvMode;
  readonly venue?: BrokerVenue;
  readonly combos: readonly ComboPositionViewDto[];
  readonly collateral: readonly CollateralPositionViewDto[];
  readonly ungroupedOptions: readonly UngroupedOptionPositionDto[];
}

export interface ExecOrder {
  readonly orderId: string;
  readonly venue?: BrokerVenue;
  readonly symbol?: string;
  readonly qty?: string;
  readonly status?: string;
  readonly state?: string;
  readonly revision?: number;
  readonly timeInForce?: OrderTimeInForce;
  readonly filled_qty?: string;
  readonly limit_price?: string | null;
  readonly legs?: readonly LegIntentInput[];
  readonly cobTelemetry?: CobTelemetryDto | null;
}

export interface ExecLegQuote {
  readonly symbol: string;
  readonly bid: string;
  readonly ask: string;
  readonly quoteSource: LegQuoteSource;
  readonly quoteTimestampSec: number;
  readonly bidSize?: number | null;
  readonly askSize?: number | null;
  readonly quoteQuality?: string | null;
}

export interface ExecComboQuote {
  readonly quotes: readonly (ExecLegQuote | null)[];
  readonly pricing: {
    readonly ok: true;
    readonly priceType: PriceType | null;
    readonly comboBidAbs: string | null;
    readonly comboMidAbs: string | null;
    readonly comboAskAbs: string | null;
    readonly comboSpreadAbs: string;
    readonly spreadPctOfMid: number | null;
  } | {
    readonly ok: false;
    readonly reason: string;
  };
}

export interface ExecPreview extends DryRunPreviewResponseDto {
  readonly signedAlpacaLimit: string | null;
  readonly venue?: BrokerVenue;
  readonly whatIfMargin?: ExecWhatIfMargin | null;
  readonly feeBreakdown?: ExecFeeBreakdown | null;
  readonly roundTripFeeBreakdown?: ExecFeeBreakdown | null;
  readonly lotEfficiency?: LotEfficiencyDto | null;
}

export type RuleTimeframe = '1m' | '5m' | '15m' | '1h';
export type RuleStructure = {
  readonly timeframe: RuleTimeframe;
  readonly anchor: NonNullable<SyntheticRuleDto['structural']>['anchor'];
  readonly direction: NonNullable<SyntheticRuleDto['structural']>['direction'];
};
export type RuleBranch = 'TP' | 'SL' | 'STRUCTURAL';
export type RuleKind = 'BRACKET' | 'TRAILING_TP' | 'SPOT_TRIGGER';
export type RuleTriggerMode = 'TICK_SPOT' | 'BAR_CLOSE' | 'COMBO_MARK';

export interface ExecRule {
  readonly env: EnvMode;
  readonly venue?: BrokerVenue;
  readonly rule_id: string;
  readonly strategy_id: string;
  readonly oca_group_id?: string | null;
  readonly ocaGroupId?: string | null;
  readonly enabled: 0 | 1 | boolean;
  readonly mode: RuleMode;
  readonly ruleKind?: RuleKind;
  readonly triggerMode?: RuleTriggerMode;
  readonly ruleQty?: number | null;
  readonly rule_qty?: number | null;
  readonly tp_close_debit_abs: string | null;
  readonly sl_close_debit_abs: string | null;
  readonly tpCloseNetDebit?: string | null;
  readonly slCloseNetDebit?: string | null;
  readonly highWaterMarkUsd?: string | null;
  readonly activationProfitUsd?: string | null;
  readonly trailingArmed?: boolean;
  readonly trailingOffsetUsd?: string | null;
  readonly trailingPctBps?: number | null;
  readonly debounceMs?: number;
  readonly hysteresisBps?: number;
  readonly debounce_seconds: number;
  readonly structural_anchor: RuleStructure['anchor'] | null;
  readonly structural_timeframe: RuleTimeframe | null;
  readonly structural_direction: RuleStructure['direction'] | null;
  readonly structural_level: string | null;
  readonly auto_exec_confirmed_at_utc_ms: number | null;
  readonly walker_config_json: string | null;
  readonly triggered_branch: RuleBranch | null;
  readonly triggered_at_utc_ms: number | null;
  readonly disabled_reason?: string | null;
  readonly last_notice_code: string | null;
}

export type ExecRuleFields = Omit<SyntheticRuleDto, 'env' | 'ruleId' | 'structural'> & {
  readonly ruleKind?: RuleKind;
  readonly triggerMode?: RuleTriggerMode;
  readonly ruleQty?: number | null;
  readonly tpCloseNetDebit?: string | null;
  readonly slCloseNetDebit?: string | null;
  readonly ocaGroupId?: string | null;
  readonly activationProfitUsd?: string | null;
  readonly trailingOffsetUsd?: string | null;
  readonly trailingPctBps?: number | null;
  readonly debounceMs?: number;
  readonly hysteresisBps?: number;
  readonly structural: (Omit<RuleStructure, 'timeframe'> & { readonly timeframe: RuleTimeframe | null; readonly level: string }) | null;
  readonly walkerConfig: LimitWalkerConfigDto | null;
  readonly confirmAutoExec?: true;
};

export interface ExecChainRow {
  readonly ticker: string;
  readonly strike: number;
  readonly expirationDate: string;
  readonly contractType: 'call' | 'put';
  readonly bid?: number | null;
  readonly ask?: number | null;
  readonly mid?: number | null;
  readonly last?: number | null;
  readonly bidSize?: number | null;
  readonly askSize?: number | null;
  readonly impliedVolatility?: number | null;
  readonly iv?: number | null;
  readonly delta?: number | null;
  readonly gamma?: number | null;
  readonly theta?: number | null;
  readonly vega?: number | null;
  readonly openInterest?: number | null;
  readonly volume?: number | null;
  readonly quoteQuality?: string | null;
}

export interface ExecUnderlying {
  readonly optionsChain?: {
    readonly availableExpirations: readonly {
      readonly expirationDate: string;
      readonly daysToExpiry?: number;
      readonly nearAtmLiquidity?: number;
      readonly loaded?: boolean;
    }[];
  } | null;
  readonly volSurfaceSummary?: {
    readonly atmIv?: number | null;
    readonly contracts: readonly ExecChainRow[];
  } | null;
  readonly marketContext?: {
    readonly spot?: number | null;
    readonly riskFreeRate?: number | null;
    readonly dividendYield?: number | null;
    readonly marketPhase?: string | null;
  };
  readonly exposureSummary?: {
    readonly gammaRegime?: string | null;
    readonly gammaFlipStatus?: string | null;
    readonly gammaFlipSpot?: number | null;
    readonly callWallStrike?: number | null;
    readonly putWallStrike?: number | null;
  } | null;
  readonly dr1Volatility?: {
    readonly status?: string | null;
    readonly vrpSpreadPts?: number | null;
    readonly iv30dPct?: number | null;
  } | null;
  readonly v22Promoted?: {
    readonly status?: string | null;
    readonly vrpRegime?: string | null;
    readonly h2?: {
      readonly value?: number | null;
      readonly staleness_flag?: boolean;
      readonly cone?: { readonly p05?: number | null; readonly p95?: number | null } | null;
    } | null;
    readonly h5?: {
      readonly value?: number | null;
      readonly staleness_flag?: boolean;
      readonly cone?: { readonly p05?: number | null; readonly p95?: number | null } | null;
    } | null;
  } | null;
  readonly envelope?: { readonly snapshot?: { readonly metrics?: { readonly spot?: number | null } } };
}

const PREFIX = '/api/v1/exec/';

export class AlpacaExecRequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { code?: unknown } | null;
    throw new AlpacaExecRequestError(response.status, typeof error?.code === 'string' ? error.code : 'EXECUTION_UNAVAILABLE');
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

function write<T>(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: object): Promise<T> {
  return request<T>(PREFIX + path, {
    method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

export const alpacaExecClient = {
  account: (signal: AbortSignal) => request<ExecAccount>(PREFIX + 'account', { signal }),
  positions: (signal: AbortSignal) => request<ExecPositions>(PREFIX + 'positions/grouped', { signal }),
  activeOrders: (signal: AbortSignal) => request<{ readonly env: EnvMode; readonly orders: readonly ExecOrder[] }>(
    PREFIX + 'orders/active', { signal }),
  quotes: (legs: readonly LegIntentInput[], signal: AbortSignal) =>
    request<ExecComboQuote>(PREFIX + 'quotes/combo?' + new URLSearchParams({ legs: JSON.stringify(legs) }), { signal }),
  underlying: (underlying: string, signal: AbortSignal) =>
    request<ExecUnderlying>('/api/snapshot?' + new URLSearchParams({ symbol: underlying, prefetch: '0' }), { signal }),
  chain: (underlying: string, expiry: string, signal: AbortSignal) =>
    request<{ readonly contracts: readonly ExecChainRow[] }>('/api/options/expiry?' + new URLSearchParams({
      symbol: underlying, expiration: expiry,
    }), { signal }),
  setMode: (env: EnvMode, confirmPhrase?: string) =>
    write<{ readonly env: EnvMode; readonly isLiveArmed: boolean; readonly isKillSwitchActive: boolean }>(
      'session/mode', 'POST', { env, confirmPhrase }),
  setVenue: (venue: BrokerVenue, confirmPhrase?: string) =>
    write<{
      readonly env: EnvMode;
      readonly venue: BrokerVenue;
      readonly isLiveArmed: boolean;
      readonly isKillSwitchActive: boolean;
      readonly venueCapabilities?: VenueCapabilitiesDto;
    }>('session/venue', 'POST', { venue, ...(confirmPhrase === undefined ? {} : { confirmPhrase }) }),
  resetSim: (initialCashUsd?: number | string) =>
    write<ExecAccount>('sim/reset', 'POST', initialCashUsd === undefined ? {} : { initialCashUsd }),
  updateSimConfig: (patch: Partial<ExecSimConfig>) =>
    write<{ readonly venue: 'LOCAL_SIM'; readonly simConfig: ExecSimConfig }>('sim/config', 'POST', patch),
  greeks: (signal?: AbortSignal) => request<ExecPortfolioGreeks>(PREFIX + 'greeks', signal === undefined ? {} : { signal }),
  portfolioAnalytics: (mutedIds?: readonly string[], signal?: AbortSignal) => {
    const qs = mutedIds !== undefined && mutedIds.length > 0
      ? '?' + new URLSearchParams({ mutedIds: mutedIds.join(',') }).toString()
      : '';
    return request<ExecPortfolioAnalytics>(PREFIX + 'portfolio/analytics' + qs, signal === undefined ? {} : { signal });
  },
  riskAlerts: (signal?: AbortSignal) =>
    request<{ readonly env: EnvMode; readonly venue: BrokerVenue; readonly alerts: readonly ExecRiskAlert[]; readonly oratsQuota?: ExecOratsQuota | null }>(
      PREFIX + 'risk-alerts',
      signal === undefined ? {} : { signal },
    ),
  preview: (intent: OrderIntentRequestDto) => write<ExecPreview>('preview', 'POST', intent),
  closePreview: (strategyId: string, closePct: 50 | 100, priceMode: 'MID' | 'NATURAL' = 'NATURAL',
    walkerConfig?: LimitWalkerConfigDto | null, extra?: { readonly timeInForce?: OrderTimeInForce; readonly ocaGroupId?: string | null }) =>
    write<ExecPreview>('combos/' + encodeURIComponent(strategyId) + '/close-preview', 'POST', {
      closePct,
      priceMode,
      walkerConfig,
      ...(extra?.timeInForce === undefined ? {} : { timeInForce: extra.timeInForce }),
      ...(extra?.ocaGroupId === undefined ? {} : { ocaGroupId: extra.ocaGroupId }),
    }),
  closePreviewByQty: (strategyId: string, closeQty: number, priceMode: 'MID' | 'NATURAL' = 'NATURAL',
    walkerConfig?: LimitWalkerConfigDto | null, extra?: { readonly timeInForce?: OrderTimeInForce; readonly ocaGroupId?: string | null }) =>
    write<ExecPreview>('combos/' + encodeURIComponent(strategyId) + '/close-preview', 'POST', {
      closeQty,
      priceMode,
      walkerConfig,
      ...(extra?.timeInForce === undefined ? {} : { timeInForce: extra.timeInForce }),
      ...(extra?.ocaGroupId === undefined ? {} : { ocaGroupId: extra.ocaGroupId }),
    }),
  rules: () => request<{ readonly env: EnvMode; readonly venue?: BrokerVenue; readonly rules: readonly ExecRule[] }>(PREFIX + 'rules'),
  createRule: (env: EnvMode, ruleId: string, fields: ExecRuleFields) =>
    write<ExecRule>('rules', 'POST', { ...fields, env, ruleId }),
  updateRule: (env: EnvMode, ruleId: string, fields: Partial<ExecRuleFields>) =>
    write<ExecRule>('rules/' + encodeURIComponent(ruleId), 'PATCH', { ...fields, env }),
  deleteRule: (ruleId: string, env: EnvMode) =>
    write<void>('rules/' + encodeURIComponent(ruleId) + '?' + new URLSearchParams({ env }), 'DELETE'),
  submit: (previewToken: string, confirmEnv: EnvMode, idempotencyKey?: string) =>
    write<{ readonly orderId: string; readonly status: string }>('submit', 'POST', { previewToken, confirmEnv, idempotencyKey }),
  metadata: (strategyId: string, patch: { readonly label?: string | null; readonly entryNetPriceSigned?: string | null }) =>
    write<ComboPositionViewDto>('combos/' + encodeURIComponent(strategyId) + '/metadata', 'PATCH', patch),
  cancel: (orderId: string) => write<void>('orders/' + encodeURIComponent(orderId), 'DELETE'),
  kill: () => write<unknown>('kill-switch', 'POST'),
};

export function alpacaExecSocketUrl(location: { readonly protocol: string; readonly host: string }): string {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/exec';
}
