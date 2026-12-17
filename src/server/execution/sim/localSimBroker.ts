import { randomBytes } from 'node:crypto';
import type {
  AdditionalUnderlyingComponent,
  BrokerAccountSnapshot,
  BrokerErrorCode,
  BrokerExecutionFill,
  BrokerExecutionLegFill,
  BrokerOrderStatusResult,
  BrokerPositionSnapshot,
  CanonicalOrderState,
  ContractDescriptor,
  ExchangeFeeProfile,
  ExecutionBroker,
  FeeBreakdownMicros,
  MatchingPolicy,
  Micros,
  NormalizedBrokerError,
  NormalizedOrderIntent,
  NormalizedOrderLeg,
  WhatIfMarginPreview,
} from '../../../core/execution/brokerContract.js';
import {
  advanceCobAttemptTracker,
  COB_LATENCY_DELTA_0,
  DEFAULT_COMBO_OPRA_TICK_MICROS,
  evaluateCalibratedCobMatch,
  evaluateStrictNaturalMatch,
  projectComboNetDebitToLegFills,
  seedXoshiro128,
  type CobRetryTrackerState,
  type ProjectedLegFill,
  type Xoshiro128State,
} from '../../../core/execution/cobMatching.js';
import type { CobTelemetryDto, OrderAction } from '../../../core/execution/types.js';
import { computeComboAlpha } from '../../../core/execution/syntheticNbbo.js';
import { parseDecimalToMicros, roundToTickMicros } from '../../../core/execution/decimalMicros.js';
import { computeIbkrComboExecutionFees, computeIbkrLegExecutionFees } from '../../../core/execution/ibkrFees.js';
import { parseOccSymbol } from '../../../core/execution/occ.js';
import {
  computeBrokerAccountSnapshot,
  evaluateCompositeRegTMargin,
  evaluateStrategyRegTMargin,
  evaluateWhatIfRegTMargin,
  type AccountMarginInput,
  type LongOptionMarketValueEntry,
  type MarginLegSpec,
} from '../../../core/execution/regTMargin.js';
import { resolveUsOptionContractIdentity } from '../../../core/options/contractStyle.js';
import type { OptionPinMutationResult, PinnedOptionContractsSnapshot } from '../../../core/optionSubscriptionPlanner.js';
import type {
  AccountRecordV2,
  ExecStoreV2,
  FillRecordV2,
  OrderRecordV2,
  PositionLotRecordV2,
  StrategyRecordV2,
  UpsertRuleV2Input,
} from '../execStoreV2.js';
import type { LiveComboPricingResult, LivePricingLegSpec, LivePricingService } from '../livePricingService.js';

export const DEFAULT_LOCAL_SIM_ACCOUNT_ID = 'LOCAL_SIM_DEFAULT';
export const DEFAULT_LOCAL_SIM_INITIAL_CASH_MICROS: Micros = 10_000_000_000n;
export const DEFAULT_LOCAL_SIM_SEED = 0x514f5432;
export const DEFAULT_LOCAL_SIM_LATENCY_MS = 250;
export const OPENING_AUCTION_GUARD_MESSAGE = 'OPENING_AUCTION_GUARD_0930_0935_ET';
export const DEFAULT_EQUITY_INITIAL_MARGIN_BPS = 5_000;
const COB_MIN_RETRY_COOLDOWN_MS = 500;

export interface OptionSubscriptionPinningPort {
  pinOptionContracts(ownerKey: string, contracts: readonly string[]): OptionPinMutationResult;
  unpinOptionContracts(ownerKey: string, contracts?: readonly string[]): OptionPinMutationResult;
  getPinnedOptionContractsSnapshot?(): PinnedOptionContractsSnapshot;
}

export interface LocalSimConfig {
  readonly initialCashMicros: Micros;
  readonly matchingPolicy: MatchingPolicy;
  readonly exchangeProfile: ExchangeFeeProfile;
  readonly latencyMs: number;
  readonly seed: number;
  readonly allowLeaps: boolean;
  readonly enforceLegacyPdtUnder25k: boolean;
  readonly simulateIbkrAutoLiquidation: boolean;
  readonly allowOpeningWindowForTest: boolean;
  readonly autoEvaluateOnSubmit: boolean;
  readonly maxQuoteAgeMs: number;
  readonly equityInitialMarginRateBps: number;
}

export interface LocalSimOrderEvent {
  readonly type: 'order_status' | 'fill' | 'account_reset' | 'expiration_settlement' | 'order_cob_tick';
  readonly occurredAtUtcMs: number;
  readonly order?: BrokerOrderStatusResult;
  readonly fill?: BrokerExecutionFill;
  readonly orderId?: string;
  readonly cobTelemetry?: CobTelemetryDto;
  readonly strategyId?: string | null;
  readonly account: BrokerAccountSnapshot;
}

export interface LocalSimLedgerReport {
  readonly initialCashMicros: Micros;
  readonly cashBalanceMicros: Micros;
  readonly deltaCashMicros: Micros;
  readonly optionMarketValueMicros: Micros;
  readonly stockMarketValueMicros: Micros;
  readonly realizedPnlMicros: Micros;
  readonly unrealizedPnlMicros: Micros;
  readonly totalFeesMicros: Micros;
  readonly driftMicros: Micros;
}

export interface LocalSimBrokerDependencies {
  readonly store: ExecStoreV2;
  readonly pricing: LivePricingService;
  readonly pinning?: OptionSubscriptionPinningPort;
  readonly nowMs?: () => number;
  readonly accountId?: string;
  readonly config?: Partial<LocalSimConfig>;
  readonly env?: NodeJS.ProcessEnv;
  readonly contractDescriptorResolver?: (symbol: string) => ContractDescriptor;
  readonly getLegTradeCount60s?: (symbol: string, nowUtcMs: number) => number | null | undefined;
}

export interface SettleOptionCashInput {
  readonly lotId: string;
  readonly settlementSpotMicros: Micros;
  readonly intrinsicPerShareMicros: Micros;
  readonly nextStatus: 'EXERCISED' | 'ASSIGNED';
  readonly occurredAtUtcMs: number;
}

export interface SettleOptionPhysicalInput {
  readonly lotId: string;
  readonly strikeMicros: Micros;
  readonly nextStatus: 'EXERCISED' | 'ASSIGNED';
  readonly occurredAtUtcMs: number;
  readonly dividendDebitPerShareMicros?: Micros;
  readonly currentSpotMicros?: Micros;
}

export interface ExpireOptionWorthlessInput {
  readonly lotId: string;
  readonly occurredAtUtcMs: number;
}

export interface ForceCloseStrategyInput {
  readonly strategyId: string;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly qty: number;
  readonly fillNetDebitMicros: Micros;
  readonly legFills: readonly ProjectedLegFill[];
  readonly occurredAtUtcMs: number;
}

const ET_CALENDAR_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ET_CLOCK_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export interface EtDateTimeParts {
  readonly tradeDateEt: string;
  readonly isWeekday: boolean;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly minuteOfDay: number;
}

export function getEtDateTimeParts(utcMs: number): EtDateTimeParts {
  const parts = ET_CLOCK_FMT.formatToParts(utcMs);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const year = map['year'] ?? '1970';
  const month = map['month'] ?? '01';
  const day = map['day'] ?? '01';
  const hour = Number(map['hour'] ?? '0');
  const minute = Number(map['minute'] ?? '0');
  const second = Number(map['second'] ?? '0');
  const weekday = map['weekday'] ?? '';
  return {
    tradeDateEt: `${year}-${month}-${day}`,
    isWeekday: weekday !== 'Sat' && weekday !== 'Sun',
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute,
  };
}

export function isOpeningAuctionWindowEt(utcMs: number): boolean {
  const et = getEtDateTimeParts(utcMs);
  return et.isWeekday && et.minuteOfDay >= 9 * 60 + 30 && et.minuteOfDay <= 9 * 60 + 34;
}

export function isDayOrderExpired(submittedAtUtcMs: number, evalNowMs: number): boolean {
  if (evalNowMs <= submittedAtUtcMs) return false;
  const subEt = getEtDateTimeParts(submittedAtUtcMs);
  const nowEt = getEtDateTimeParts(evalNowMs);
  if (subEt.isWeekday && subEt.minuteOfDay < 16 * 60) {
    return (
      nowEt.tradeDateEt > subEt.tradeDateEt ||
      (nowEt.tradeDateEt === subEt.tradeDateEt && nowEt.minuteOfDay >= 16 * 60)
    );
  }
  if (nowEt.tradeDateEt <= subEt.tradeDateEt) {
    return false;
  }
  const dayGap = daysBetweenCalendarDates(subEt.tradeDateEt, nowEt.tradeDateEt);
  if (dayGap >= 4) {
    return true;
  }
  return nowEt.isWeekday && nowEt.minuteOfDay >= 16 * 60;
}

export function resolveInitialCashFromEnv(env: NodeJS.ProcessEnv | undefined): Micros {
  const raw = env?.['EXEC_LOCAL_SIM_INITIAL_CASH_USD']?.trim();
  if (raw === undefined || raw === '') {
    return DEFAULT_LOCAL_SIM_INITIAL_CASH_MICROS;
  }
  const parsed = parseDecimalToMicros(raw);
  if (parsed === null || parsed <= 0n) {
    throw new RangeError('INVALID_EXEC_LOCAL_SIM_INITIAL_CASH_USD');
  }
  return parsed;
}

export function defaultOptionContractDescriptor(symbol: string): ContractDescriptor {
  const rawUpper = symbol.trim().toUpperCase();
  const clean = rawUpper.replace(/^O:/, '');
  const parsed = parseOccSymbol(clean);
  if (parsed === null) {
    const adjustedOrCompactMatch =
      /^([A-Z0-9./-]{1,6})( {0,5})([0-9]{2})([0-9]{2})([0-9]{2})([CP])([0-9]{8})(?![\s\S])/.exec(
        clean,
      );
    if (adjustedOrCompactMatch !== null) {
      const root = adjustedOrCompactMatch[1] ?? clean;
      const year = adjustedOrCompactMatch[3] ?? '70';
      const month = adjustedOrCompactMatch[4] ?? '01';
      const day = adjustedOrCompactMatch[5] ?? '01';
      const optType = adjustedOrCompactMatch[6] === 'P' ? 'P' : 'C';
      const strikeStr = adjustedOrCompactMatch[7] ?? '0';
      const identity = resolveUsOptionContractIdentity({
        optionSymbol: clean,
        underlyingSymbol: root,
      });
      const canonicalSpec = identity.canonicalRootSpec;
      const isStandard =
        identity.exerciseStyle !== 'UNKNOWN' && identity.settlementType !== 'UNKNOWN';
      return {
        symbol: clean,
        assetClass: 'US_OPTION',
        underlying: identity.underlyingSymbol || root,
        expiration: `20${year}-${month}-${day}`,
        optionType: optType,
        strikeMicros: BigInt(strikeStr) * 1_000n,
        multiplier: canonicalSpec?.standardMultiplier ?? 100,
        minTickMicros: 10_000n,
        exerciseStyle: identity.exerciseStyle === 'EUROPEAN' ? 'EUROPEAN' : 'AMERICAN',
        settlementType: identity.settlementType === 'CASH' ? 'CASH' : 'PHYSICAL',
        settlementTime: canonicalSpec?.expirationSettlementStyle === 'AM' ? 'AM' : 'PM',
        isStandard,
      };
    }
    if (rawUpper.startsWith('O:')) {
      return {
        symbol: clean,
        assetClass: 'US_OPTION',
        underlying: clean,
        multiplier: 100,
        minTickMicros: 10_000n,
        exerciseStyle: 'AMERICAN',
        settlementType: 'PHYSICAL',
        settlementTime: 'PM',
        isStandard: false,
      };
    }
    return {
      symbol: clean,
      assetClass: 'US_EQUITY',
      underlying: clean,
      multiplier: 1,
      minTickMicros: 10_000n,
      exerciseStyle: 'EQUITY_SPOT',
      settlementType: 'PHYSICAL',
      settlementTime: 'PM',
      isStandard: true,
    };
  }

  const identity = resolveUsOptionContractIdentity({
    optionSymbol: parsed.compactSymbol,
    underlyingSymbol: parsed.underlying,
  });
  const canonicalSpec = identity.canonicalRootSpec;
  const isStandard =
    identity.exerciseStyle !== 'UNKNOWN' && identity.settlementType !== 'UNKNOWN';
  const exerciseStyle =
    identity.exerciseStyle === 'EUROPEAN'
      ? 'EUROPEAN'
      : 'AMERICAN';
  const settlementType = identity.settlementType === 'CASH' ? 'CASH' : 'PHYSICAL';
  const settlementTime = canonicalSpec?.expirationSettlementStyle === 'AM' ? 'AM' : 'PM';
  const multiplier = canonicalSpec?.standardMultiplier ?? 100;

  return {
    symbol: parsed.compactSymbol,
    assetClass: 'US_OPTION',
    underlying: identity.underlyingSymbol || parsed.underlying,
    expiration: parsed.expiration,
    optionType: parsed.optionType,
    strikeMicros: parsed.strikeMicros,
    multiplier,
    minTickMicros: 10_000n,
    exerciseStyle,
    settlementType,
    settlementTime,
    isStandard,
  };
}

function isTerminalState(state: CanonicalOrderState): boolean {
  return state === 'FILLED' || state === 'CANCELED' || state === 'REJECTED' || state === 'EXPIRED';
}

function toOrderStatusResult(order: OrderRecordV2): BrokerOrderStatusResult {
  const remainingQty = Math.max(0, order.qty - order.filledQty);
  return {
    orderId: order.orderId,
    clientOrderId: order.clientOrderId,
    venueOrderId: order.venueOrderId,
    venue: order.venue,
    state: order.state,
    qty: order.qty,
    filledQty: order.filledQty,
    remainingQty,
    avgFillNetDebitMicros: order.avgFillNetDebitMicros,
    revision: order.revision,
    updatedAtUtcMs: order.updatedAtUtcMs,
    ...(order.error !== null ? { error: order.error } : {}),
  };
}

function parseJsonSafe(raw: string | null): Readonly<Record<string, unknown>> | null {
  if (raw === null || raw === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null;
  } catch {
    return null;
  }
}

function parseReserveFromPayload(payload: Readonly<Record<string, unknown>> | null): Micros | null {
  if (payload === null) return null;
  const raw = payload['reserveMicros'];
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    return BigInt(raw);
  }
  if (raw !== null && typeof raw === 'object' && '__bigint' in raw) {
    const b = (raw as { readonly __bigint?: unknown }).__bigint;
    if (typeof b === 'string' && /^-?\d+$/.test(b)) {
      return BigInt(b);
    }
  }
  return null;
}

function daysBetweenCalendarDates(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

function computeHalfMicros(bid: number, ask: number): Micros | null {
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) {
    return null;
  }
  const bMicros = parseDecimalToMicros(bid.toFixed(6));
  const aMicros = parseDecimalToMicros(ask.toFixed(6));
  if (bMicros === null || aMicros === null || bMicros <= 0n || aMicros < bMicros) {
    return null;
  }
  return roundToTickMicros(bMicros + aMicros, 2n, 'NEAREST_HALF_EVEN') / 2n;
}

function isClosingLegForAction(leg: NormalizedOrderLeg, action: OrderAction): boolean {
  if (action === 'OPEN') return false;
  if (action === 'ROLL') {
    return leg.positionIntent === 'buy_to_close' || leg.positionIntent === 'sell_to_close';
  }
  return true;
}

export function computePostRollStrategyLegs(
  stratLegs: readonly NormalizedOrderLeg[],
  rollLegs: readonly NormalizedOrderLeg[],
): readonly NormalizedOrderLeg[] | null {
  const remaining: NormalizedOrderLeg[] = [...stratLegs];
  let closedCount = 0;
  let openedCount = 0;
  for (const leg of rollLegs) {
    if (leg.positionIntent === 'buy_to_close' || leg.positionIntent === 'sell_to_close') {
      const idx = remaining.findIndex(
        (cand) =>
          cand.symbol === leg.symbol &&
          cand.side !== leg.side &&
          cand.ratioQty === leg.ratioQty,
      );
      if (idx === -1) {
        return null;
      }
      remaining.splice(idx, 1);
      closedCount += 1;
    } else {
      remaining.push({ ...leg });
      openedCount += 1;
    }
  }
  if (closedCount === 0 || openedCount === 0 || remaining.length === 0) {
    return null;
  }
  return remaining;
}

function inferStrategyTypeFromLegs(
  legs: readonly MarginLegSpec[],
  strategyKind: string,
): string {
  if (strategyKind === 'LONG_SINGLE') return 'CUSTOM_DEFINED';
  if (strategyKind === 'IRON_CONDOR') return 'IRON_CONDOR';
  if (strategyKind === 'VERTICAL_DEBIT' && legs.length === 2) {
    const call = legs[0]?.descriptor.optionType === 'C';
    return call ? 'BULL_CALL_DEBIT' : 'BEAR_PUT_DEBIT';
  }
  if (strategyKind === 'VERTICAL_CREDIT' && legs.length === 2) {
    const put = legs[0]?.descriptor.optionType === 'P';
    return put ? 'BULL_PUT_CREDIT' : 'BEAR_CALL_CREDIT';
  }
  return 'CUSTOM_DEFINED';
}

class RollingTradeActivityTracker {
  private readonly lastSeenBySymbol = new Map<
    string,
    { readonly tradeCount: number; readonly tradeTimestampMs: number | null }
  >();
  private readonly windowEventsBySymbol = new Map<
    string,
    Array<{ readonly tsMs: number; readonly count: number }>
  >();

  public clear(): void {
    this.lastSeenBySymbol.clear();
    this.windowEventsBySymbol.clear();
  }

  public observeAndGetNu60(
    symbol: string,
    source: 'WS' | 'REST_SNAPSHOT' | 'UNAVAILABLE',
    tradeCount: number,
    tradeTimestampMs: number | null,
    nowUtcMs: number,
  ): number {
    const key = symbol.trim().toUpperCase();
    const cutoff = nowUtcMs - 60_000;
    const events = this.windowEventsBySymbol.get(key) ?? [];
    const pruned = events.filter((e) => e.tsMs >= cutoff && e.tsMs <= nowUtcMs);
    this.windowEventsBySymbol.set(key, pruned);

    if (source !== 'WS') {
      return pruned.reduce((acc, e) => acc + e.count, 0);
    }

    const prev = this.lastSeenBySymbol.get(key);
    this.lastSeenBySymbol.set(key, { tradeCount, tradeTimestampMs });

    if (tradeCount <= 0 || tradeTimestampMs === null || tradeTimestampMs < cutoff) {
      return pruned.reduce((acc, e) => acc + e.count, 0);
    }

    if (prev === undefined) {
      if (tradeTimestampMs >= cutoff && tradeTimestampMs <= nowUtcMs && tradeCount > 0) {
        pruned.push({ tsMs: tradeTimestampMs, count: 1 });
      }
    } else if (tradeCount > prev.tradeCount) {
      const delta = tradeCount - prev.tradeCount;
      if (tradeTimestampMs >= cutoff && tradeTimestampMs <= nowUtcMs) {
        pruned.push({ tsMs: tradeTimestampMs, count: delta });
      }
    }

    return pruned.reduce((acc, e) => acc + e.count, 0);
  }
}

export class LocalSimBroker implements ExecutionBroker {
  public readonly venue = 'LOCAL_SIM' as const;
  private readonly store: ExecStoreV2;
  private readonly pricing: LivePricingService;
  private readonly pinning: OptionSubscriptionPinningPort | undefined;
  private readonly nowMs: () => number;
  private readonly accountId: string;
  private readonly contractDescriptorResolver: (symbol: string) => ContractDescriptor;
  private readonly getLegTradeCount60sHook:
    | ((symbol: string, nowUtcMs: number) => number | null | undefined)
    | undefined;

  private config: LocalSimConfig;
  private rngState: Xoshiro128State;
  private readonly listeners = new Set<(event: LocalSimOrderEvent) => void>();
  private readonly orderRemainingReserve = new Map<string, Micros>();
  private readonly feeSegmentStartFillCountByOrderId = new Map<string, number>();
  private readonly pendingModifiedFeeFloorOrders = new Set<string>();
  private readonly readyAtUtcMsByOrderId = new Map<string, number>();
  private readonly prevMidByOrderId = new Map<string, Micros>();
  private readonly cobTrackerByOrderId = new Map<string, CobRetryTrackerState>();
  private readonly lastCobEvalByOrderId = new Map<string, { readonly tsMs: number; readonly nbboKey: string }>();
  private readonly awaitingWsLoggedRevisionByOrderId = new Map<string, number>();
  private readonly cobTelemetryByOrderId = new Map<string, CobTelemetryDto>();
  private readonly ownedPinKeys = new Set<string>();
  private readonly activityTracker = new RollingTradeActivityTracker();
  private seqCounter = 0;

  public constructor(deps: LocalSimBrokerDependencies) {
    this.store = deps.store;
    this.pricing = deps.pricing;
    this.pinning = deps.pinning;
    this.nowMs = deps.nowMs ?? Date.now;
    this.accountId = deps.accountId ?? DEFAULT_LOCAL_SIM_ACCOUNT_ID;
    this.contractDescriptorResolver = deps.contractDescriptorResolver ?? defaultOptionContractDescriptor;
    this.getLegTradeCount60sHook = deps.getLegTradeCount60s;

    const initialCashMicros =
      deps.config?.initialCashMicros ?? resolveInitialCashFromEnv(deps.env);
    const seed = deps.config?.seed ?? DEFAULT_LOCAL_SIM_SEED;
    const latencyMs = deps.config?.latencyMs ?? DEFAULT_LOCAL_SIM_LATENCY_MS;
    if (!Number.isFinite(latencyMs) || latencyMs < 0) {
      throw new RangeError('INVALID_LOCAL_SIM_LATENCY');
    }

    this.config = {
      initialCashMicros,
      matchingPolicy: deps.config?.matchingPolicy ?? 'CALIBRATED_COB',
      exchangeProfile: deps.config?.exchangeProfile ?? 'PRO_RATA_NEUTRAL',
      latencyMs,
      seed,
      allowLeaps: deps.config?.allowLeaps ?? false,
      enforceLegacyPdtUnder25k: deps.config?.enforceLegacyPdtUnder25k ?? false,
      simulateIbkrAutoLiquidation: deps.config?.simulateIbkrAutoLiquidation ?? true,
      allowOpeningWindowForTest: deps.config?.allowOpeningWindowForTest ?? false,
      autoEvaluateOnSubmit: deps.config?.autoEvaluateOnSubmit ?? false,
      maxQuoteAgeMs: deps.config?.maxQuoteAgeMs ?? 15_000,
      equityInitialMarginRateBps:
        deps.config?.equityInitialMarginRateBps ?? DEFAULT_EQUITY_INITIAL_MARGIN_BPS,
    };
    this.rngState = seedXoshiro128(this.config.seed);

    this.ensureAccountAndHydrateState();
  }

  private ensureAccountAndHydrateState(): void {
    const existing = this.store.getAccount(this.accountId);
    if (existing === undefined) {
      this.store.upsertAccount({
        accountId: this.accountId,
        venue: this.venue,
        cashBalanceMicros: this.config.initialCashMicros,
        initialMarginReqMicros: 0n,
        maintenanceMarginReqMicros: 0n,
        openOrderReserveMicros: 0n,
        updatedAtUtcMs: this.nowMs(),
      });
    }

    for (const lot of this.store.listPositionLots({
      venue: this.venue,
      assetClass: 'US_OPTION',
      status: 'OPEN',
    })) {
      if (lot.signedQty !== 0n) {
        this.pinOwner(`POS:${lot.lotId}`, [lot.symbol]);
      }
    }

    for (const order of this.store.listOpenOrders(this.venue)) {
      this.pinOwner(
        `ORD:${order.orderId}`,
        order.legs.map((l) => l.symbol),
      );
      this.readyAtUtcMsByOrderId.set(order.orderId, order.updatedAtUtcMs + this.config.latencyMs);
      const events = this.store.listOrderEvents(order.orderId);
      let reserve: Micros = 0n;
      let segmentStartFillCount: number | undefined;
      let lastModifiedSegmentTs = -1;
      for (const ev of events) {
        const payload = parseJsonSafe(ev.payloadJson);
        const r = parseReserveFromPayload(payload);
        if (r !== null) {
          reserve = r;
        }
        if (
          ev.eventType === 'REMAINDER_MODIFIED_AFTER_PARTIAL_FILL' ||
          payload?.['modifiedAfterPartialFill'] === true
        ) {
          lastModifiedSegmentTs = ev.occurredAtUtcMs;
          if (typeof payload?.['segmentStartFillCount'] === 'number') {
            segmentStartFillCount = payload['segmentStartFillCount'];
          }
        }
      }
      this.orderRemainingReserve.set(order.orderId, reserve);
      if (lastModifiedSegmentTs >= 0) {
        const orderFills = this.store.listFillsByOrder(order.orderId);
        const segStart =
          segmentStartFillCount ??
          orderFills.filter((f) => f.occurredAtUtcMs <= lastModifiedSegmentTs).length;
        this.feeSegmentStartFillCountByOrderId.set(order.orderId, segStart);
        if (orderFills.length <= segStart) {
          this.pendingModifiedFeeFloorOrders.add(order.orderId);
        }
      }
      if (order.cobAttempts > 0 || order.cobBestAlpha !== null) {
        this.cobTrackerByOrderId.set(order.orderId, {
          orderId: order.orderId,
          revision: order.revision,
          attemptCount: order.cobAttempts,
          bestAlphaEffSeen: order.cobBestAlpha ?? Number.NEGATIVE_INFINITY,
        });
      }
    }
  }

  private nextId(prefix: string): string {
    this.seqCounter += 1;
    return `${prefix}-${String(this.seqCounter)}-${randomBytes(4).toString('hex')}`;
  }

  private pinOwner(ownerKey: string, symbols: readonly string[]): OptionPinMutationResult | null {
    if (this.pinning === undefined || symbols.length === 0) {
      return null;
    }
    const res = this.pinning.pinOptionContracts(ownerKey, symbols);
    if (!res.blocked) {
      this.ownedPinKeys.add(ownerKey);
    }
    return res;
  }

  private unpinOwner(ownerKey: string, contracts?: readonly string[]): void {
    if (this.pinning === undefined) {
      return;
    }
    this.pinning.unpinOptionContracts(ownerKey, contracts);
    if (contracts === undefined) {
      this.ownedPinKeys.delete(ownerKey);
    }
  }

  public describeContract(symbol: string): ContractDescriptor {
    return this.contractDescriptorResolver(symbol);
  }

  public getConfig(): LocalSimConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<LocalSimConfig>): LocalSimConfig {
    if (patch.latencyMs !== undefined && (!Number.isFinite(patch.latencyMs) || patch.latencyMs < 0)) {
      throw new RangeError('INVALID_LOCAL_SIM_LATENCY');
    }
    if (
      patch.equityInitialMarginRateBps !== undefined &&
      (!Number.isSafeInteger(patch.equityInitialMarginRateBps) ||
        patch.equityInitialMarginRateBps < 0 ||
        patch.equityInitialMarginRateBps > 10_000)
    ) {
      throw new RangeError('INVALID_EQUITY_INITIAL_MARGIN_RATE');
    }
    this.config = {
      ...this.config,
      ...patch,
    };
    if (patch.seed !== undefined) {
      this.rngState = seedXoshiro128(this.config.seed);
    }
    return this.getConfig();
  }

  public subscribeEvents(listener: (event: LocalSimOrderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitEvent(event: LocalSimOrderEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }

  public async resetAccount(
    initialCashMicros: Micros = this.config.initialCashMicros,
  ): Promise<BrokerAccountSnapshot> {
    if (initialCashMicros <= 0n) {
      throw new RangeError('INVALID_RESET_INITIAL_CASH');
    }
    const keysToUnpin = new Set<string>(this.ownedPinKeys);
    for (const order of this.store.listOpenOrders(this.venue)) {
      keysToUnpin.add(`ORD:${order.orderId}`);
    }
    for (const lot of this.store.listPositionLots({ venue: this.venue, assetClass: 'US_OPTION', status: 'OPEN' })) {
      keysToUnpin.add(`POS:${lot.lotId}`);
    }

    const now = this.nowMs();
    this.store.resetVenueState({
      accountId: this.accountId,
      venue: this.venue,
      initialCashMicros,
      updatedAtUtcMs: now,
    });
    this.config = { ...this.config, initialCashMicros };
    this.rngState = seedXoshiro128(this.config.seed);
    this.orderRemainingReserve.clear();
    this.feeSegmentStartFillCountByOrderId.clear();
    this.pendingModifiedFeeFloorOrders.clear();
    this.readyAtUtcMsByOrderId.clear();
    this.prevMidByOrderId.clear();
    this.cobTrackerByOrderId.clear();
    this.lastCobEvalByOrderId.clear();
    this.awaitingWsLoggedRevisionByOrderId.clear();
    this.cobTelemetryByOrderId.clear();
    this.activityTracker.clear();

    for (const key of keysToUnpin) {
      this.unpinOwner(key);
    }
    this.ownedPinKeys.clear();

    const snap = await this.getAccount();
    this.emitEvent({
      type: 'account_reset',
      occurredAtUtcMs: now,
      account: snap,
    });
    return snap;
  }

  private resolveOptionMarkMicros(lot: PositionLotRecordV2): Micros | null {
    const snap = this.pricing.getLiveOptionQuoteSnapshot(lot.symbol);
    if (snap === undefined) {
      return null;
    }
    if (
      snap.quoteQuality === 'ONE_SIDED_ZERO_BID' &&
      snap.ask !== null &&
      Number.isFinite(snap.ask) &&
      snap.ask > 0
    ) {
      const askMicros = parseDecimalToMicros(snap.ask.toFixed(6));
      if (askMicros === null || askMicros <= 0n) {
        return null;
      }
      if (lot.signedQty > 0n) {
        if (askMicros <= 50_000n) {
          return 0n;
        }
        const half = askMicros / 2n;
        const askMinusTick = askMicros - 10_000n;
        return half < askMinusTick ? half : askMinusTick;
      }
      return askMicros;
    }
    if (snap.bid === null || snap.ask === null) {
      return null;
    }
    if (snap.quoteQuality === 'LOCKED_QUOTE') {
      const m = parseDecimalToMicros(snap.bid.toFixed(6));
      return m;
    }
    if (snap.quoteQuality === 'VALID_TWO_SIDED') {
      return computeHalfMicros(snap.bid, snap.ask);
    }
    return null;
  }

  private resolveEquityMarkMicros(lot: PositionLotRecordV2): Micros | null {
    const underlyingObs = this.pricing.getLiveUnderlyingQuote(lot.symbol);
    if (underlyingObs !== undefined && underlyingObs.price !== null && Number.isFinite(underlyingObs.price) && underlyingObs.price > 0) {
      return parseDecimalToMicros(underlyingObs.price.toFixed(6));
    }
    return null;
  }

  private buildAccountMarginInputSync(
    nowUtcMs: number,
    openOrderReserveOverrideMicros?: Micros,
  ): AccountMarginInput {
    const account = this.store.getAccount(this.accountId);
    if (account === undefined) {
      throw new Error('LOCAL_SIM_ACCOUNT_MISSING');
    }

    const todayEt = ET_CALENDAR_FMT.format(nowUtcMs);
    const openLots = this.store.listPositionLots({ venue: this.venue, status: 'OPEN' });

    let stockMarketValueMicros = 0n;
    let longOptionsMarketValueMicros = 0n;
    let shortOptionsMarketValueMicros = 0n;
    const longOptionEntries: LongOptionMarketValueEntry[] = [];

    for (const lot of openLots) {
      if (lot.signedQty === 0n) continue;
      if (lot.assetClass === 'US_EQUITY') {
        const spot = this.resolveEquityMarkMicros(lot);
        const mvPerShare =
          spot ??
          (lot.avgNetDebitPerUnitMicros < 0n
            ? -lot.avgNetDebitPerUnitMicros
            : lot.avgNetDebitPerUnitMicros);
        stockMarketValueMicros += lot.signedQty * mvPerShare;
        continue;
      }

      const mark = this.resolveOptionMarkMicros(lot);
      const signedMv =
        mark !== null
          ? lot.signedQty * BigInt(lot.multiplier) * mark
          : lot.totalCostMicros;

      if (lot.signedQty > 0n) {
        longOptionsMarketValueMicros += signedMv;
        const dteDays =
          lot.expiration !== undefined ? daysBetweenCalendarDates(todayEt, lot.expiration) : 0;
        const desc = this.describeContract(lot.symbol);
        longOptionEntries.push({
          marketValueMicros: signedMv,
          dteDays,
          isStandard: lot.isStandard && desc.isStandard,
          isBinary: desc.isBinary === true,
          hasAdditionalUnderlyings:
            desc.additionalUnderlyings !== undefined && desc.additionalUnderlyings.length > 0,
        });
      } else {
        shortOptionsMarketValueMicros += signedMv;
      }
    }

    return {
      venue: this.venue,
      accountId: this.accountId,
      asOfUtcMs: nowUtcMs,
      cashBalanceMicros: account.cashBalanceMicros,
      stockMarketValueMicros,
      initialMarginReqMicros: account.initialMarginReqMicros,
      maintenanceMarginReqMicros: account.maintenanceMarginReqMicros,
      openOrderReserveMicros: openOrderReserveOverrideMicros ?? account.openOrderReserveMicros,
      allowLeaps: this.config.allowLeaps,
      longOptionsMarketValueMicros,
      shortOptionsMarketValueMicros,
      longOptionsMarketValueEntries: longOptionEntries,
    };
  }

  private computeAccountSnapshotSync(nowUtcMs = this.nowMs()): BrokerAccountSnapshot {
    return computeBrokerAccountSnapshot(this.buildAccountMarginInputSync(nowUtcMs));
  }

  public getAccount(): Promise<BrokerAccountSnapshot> {
    return Promise.resolve(this.computeAccountSnapshotSync(this.nowMs()));
  }

  public listPositions(): Promise<readonly BrokerPositionSnapshot[]> {
    const openLots = this.store.listPositionLots({ venue: this.venue, status: 'OPEN' });
    const out: BrokerPositionSnapshot[] = [];
    for (const lot of openLots) {
      if (lot.signedQty === 0n) continue;
      const mark =
        lot.assetClass === 'US_EQUITY'
          ? this.resolveEquityMarkMicros(lot)
          : this.resolveOptionMarkMicros(lot);
      const marketValueMicros =
        mark === null ? null : lot.signedQty * BigInt(lot.multiplier) * mark;
      const unrealizedPnlMicros =
        marketValueMicros === null ? null : marketValueMicros - lot.totalCostMicros;
      out.push({
        positionId: lot.lotId,
        symbol: lot.symbol,
        assetClass: lot.assetClass,
        underlying: lot.underlying,
        signedQty: lot.signedQty,
        multiplier: lot.multiplier,
        avgNetDebitPerUnitMicros: lot.avgNetDebitPerUnitMicros,
        marketValueMicros,
        unrealizedPnlMicros,
        ...(lot.expiration !== undefined ? { expiration: lot.expiration } : {}),
        ...(lot.optionType !== undefined ? { optionType: lot.optionType } : {}),
        ...(lot.strikeMicros !== undefined ? { strikeMicros: lot.strikeMicros } : {}),
        ...(lot.exerciseStyle !== undefined ? { exerciseStyle: lot.exerciseStyle } : {}),
        isStandard: lot.isStandard,
      });
    }
    return Promise.resolve(out);
  }

  private buildMarginLegsAndValidate(
    intent: NormalizedOrderIntent,
  ):
    | { readonly ok: true; readonly marginLegs: readonly MarginLegSpec[]; readonly descriptors: readonly ContractDescriptor[] }
    | { readonly ok: false; readonly code: BrokerErrorCode; readonly reason: string } {
    if (intent.legs.length < 1 || intent.legs.length > 4) {
      return { ok: false, code: 'INVALID_ORDER_INTENT', reason: 'Orders must contain 1 to 4 legs' };
    }
    if (!Number.isSafeInteger(intent.qty) || intent.qty <= 0) {
      return { ok: false, code: 'INVALID_ORDER_INTENT', reason: 'Order qty must be a positive safe integer' };
    }

    const descriptors: ContractDescriptor[] = [];
    const marginLegs: MarginLegSpec[] = [];
    for (const leg of intent.legs) {
      if (leg.assetClass !== 'US_OPTION') {
        return { ok: false, code: 'INVALID_CONTRACT_SPEC', reason: `Unsupported assetClass on ${leg.symbol}` };
      }
      if (!Number.isSafeInteger(leg.ratioQty) || leg.ratioQty <= 0) {
        return { ok: false, code: 'INVALID_ORDER_INTENT', reason: `Invalid ratioQty on ${leg.symbol}` };
      }
      const desc = this.describeContract(leg.symbol);
      const extra: readonly AdditionalUnderlyingComponent[] | undefined = desc.additionalUnderlyings;
      if (desc.isBinary === true || !desc.isStandard || (extra !== undefined && extra.length > 0)) {
        return {
          ok: false,
          code: 'NON_STANDARD_OR_BINARY_CONTRACT',
          reason: `Rejected non-standard, binary, or adjusted contract ${desc.symbol}`,
        };
      }
      const parsed = parseOccSymbol(desc.symbol);
      if (parsed === null || (desc.underlying !== intent.underlying && parsed.underlying !== intent.underlying)) {
        return {
          ok: false,
          code: 'INVALID_ORDER_INTENT',
          reason: `Leg ${leg.symbol} underlying does not match ${intent.underlying}`,
        };
      }
      descriptors.push(desc);
      marginLegs.push({
        descriptor: desc,
        side: leg.side,
        ratioQty: leg.ratioQty,
      });
    }

    const effectiveTick =
      intent.routingPolicy.comboTickMicros ??
      (descriptors.length >= 2 ? 10_000n : (descriptors[0]?.minTickMicros ?? 10_000n));
    if (effectiveTick <= 0n || intent.limitNetDebitMicros % effectiveTick !== 0n) {
      return {
        ok: false,
        code: 'INVALID_PRICE_TICK',
        reason: `limitNetDebitMicros=${intent.limitNetDebitMicros.toString()} is not aligned to tick ${effectiveTick.toString()}`,
      };
    }

    return { ok: true, marginLegs, descriptors };
  }

  private estimateOrderFeesMicros(
    legs: readonly NormalizedOrderLeg[],
    descriptors: readonly ContractDescriptor[],
    qty: number,
    tradeDate: string,
    exchangeProfile: ExchangeFeeProfile,
  ): FeeBreakdownMicros {
    const feeSpecs = legs.map((leg, i) => {
      const desc = descriptors[i];
      const snap = this.pricing.getLiveOptionQuoteSnapshot(leg.symbol);
      const priceHint =
        leg.side === 'buy'
          ? (snap?.ask !== null && snap?.ask !== undefined && snap.ask >= 0 ? parseDecimalToMicros(snap.ask.toFixed(6)) : null)
          : (snap?.bid !== null && snap?.bid !== undefined && snap.bid >= 0 ? parseDecimalToMicros(snap.bid.toFixed(6)) : null);
      const estPriceMicros = priceHint ?? 100_000n;
      const isIndex = desc?.settlementType === 'CASH';
      return {
        symbol: leg.symbol,
        assetClass: 'US_OPTION' as const,
        side: leg.side,
        quantity: qty * leg.ratioQty,
        ratioQty: leg.ratioQty,
        multiplier: desc?.multiplier ?? 100,
        fillPriceMicros: estPriceMicros,
        isIndex,
      };
    });
    return computeIbkrComboExecutionFees({
      filledOrderQty: qty,
      legs: feeSpecs,
      tradeDate,
      exchangeProfile,
    }).orderFees;
  }

  private resolveClosingReleasedMarginMicros(
    intent: NormalizedOrderIntent,
    marginLegs: readonly MarginLegSpec[],
  ): Micros | undefined {
    if (intent.action === 'OPEN') {
      return undefined;
    }
    if (intent.strategyId !== undefined) {
      const strat = this.store.getStrategy(intent.strategyId);
      if (strat !== undefined && strat.openQty > 0) {
        const stratMarginLegs: MarginLegSpec[] = strat.legs.map((l) => ({
          descriptor: this.describeContract(l.symbol),
          side: l.side,
          ratioQty: l.ratioQty,
        }));
        const currentStratReq = evaluateStrategyRegTMargin(stratMarginLegs, strat.openQty);
        const remainingQtyAfter = Math.max(0, strat.openQty - intent.qty);
        const remainingReq =
          remainingQtyAfter === 0
            ? { ok: true, initMarginReqMicros: 0n }
            : evaluateStrategyRegTMargin(stratMarginLegs, remainingQtyAfter);
        if (currentStratReq.ok && remainingReq.ok) {
          const delta = currentStratReq.initMarginReqMicros - remainingReq.initMarginReqMicros;
          return delta > 0n ? delta : 0n;
        }
      }
    }
    const inverted = marginLegs.map((l) => ({
      ...l,
      side: l.side === 'buy' ? ('sell' as const) : ('buy' as const),
    }));
    const est = evaluateStrategyRegTMargin(inverted, intent.qty);
    return est.ok ? est.initMarginReqMicros : undefined;
  }

  private failWhatIf(
    code: BrokerErrorCode,
    reason: string,
    pre: BrokerAccountSnapshot,
    commissionEstimateMicros = 0n,
  ): WhatIfMarginPreview {
    return {
      ok: false,
      strategyKind: 'INVALID',
      initMarginChangeMicros: 0n,
      maintMarginChangeMicros: 0n,
      cashBalanceAfterMicros: pre.cashBalanceMicros,
      equityWithLoanAfterMicros: pre.equityWithLoanMicros,
      initialMarginReqAfterMicros: pre.initialMarginReqMicros,
      maintenanceMarginReqAfterMicros: pre.maintenanceMarginReqMicros,
      availableFundsAfterMicros: pre.availableFundsMicros,
      excessLiquidityAfterMicros: pre.excessLiquidityMicros,
      intradayMarginDeficitAfterMicros: pre.intradayMarginDeficitMicros,
      commissionEstimateMicros,
      rejectCode: code,
      rejectReason: reason,
    };
  }

  public async whatIfMargin(intent: NormalizedOrderIntent): Promise<WhatIfMarginPreview> {
    const evalNowMs = intent.submittedAtUtcMs || this.nowMs();
    const pre = this.computeAccountSnapshotSync(evalNowMs);
    const validated = this.buildMarginLegsAndValidate(intent);
    if (!validated.ok) {
      return this.failWhatIf(validated.code, validated.reason, pre);
    }

    if (
      intent.action === 'OPEN' &&
      !this.config.allowOpeningWindowForTest &&
      isOpeningAuctionWindowEt(evalNowMs)
    ) {
      return this.failWhatIf(
        'STALE_OR_MISSING_QUOTES',
        OPENING_AUCTION_GUARD_MESSAGE,
        pre,
      );
    }

    const tradeDate = getEtDateTimeParts(evalNowMs).tradeDateEt;
    const estFees = this.estimateOrderFeesMicros(
      intent.legs,
      validated.descriptors,
      intent.qty,
      tradeDate,
      intent.routingPolicy.exchangeProfile,
    );

    const rawAccount = this.store.getAccount(this.accountId);
    if (rawAccount === undefined) {
      return this.failWhatIf('INTERNAL_BROKER_ERROR', 'Account missing', pre, estFees.totalFeeMicros);
    }

    const accountMarginInput = this.buildAccountMarginInputSync(evalNowMs);

    if (intent.action === 'ROLL') {
      if (intent.strategyId === undefined) {
        return this.failWhatIf(
          'INVALID_ORDER_INTENT',
          'ROLL requires strategyId',
          pre,
          estFees.totalFeeMicros,
        );
      }
      const strat = this.store.getStrategy(intent.strategyId);
      if (strat === undefined || strat.openQty < intent.qty) {
        return this.failWhatIf(
          'INVALID_ORDER_INTENT',
          'Insufficient open strategy quantity for ROLL',
          pre,
          estFees.totalFeeMicros,
        );
      }
      const postRollLegs = computePostRollStrategyLegs(strat.legs, intent.legs);
      if (postRollLegs === null) {
        return this.failWhatIf(
          'INVALID_ORDER_INTENT',
          'ROLL legs do not match strategy open legs',
          pre,
          estFees.totalFeeMicros,
        );
      }
      const toMarginLegs = (ls: readonly NormalizedOrderLeg[]): MarginLegSpec[] =>
        ls.map((l) => ({
          descriptor: this.describeContract(l.symbol),
          side: l.side,
          ratioQty: l.ratioQty,
        }));
      const beforeMargin = evaluateCompositeRegTMargin(toMarginLegs(strat.legs), strat.openQty);
      if (!beforeMargin.ok) {
        return this.failWhatIf(
          beforeMargin.rejectCode ?? 'INVALID_ORDER_INTENT',
          beforeMargin.rejectReason ?? 'Unable to compute pre-roll strategy margin',
          pre,
          estFees.totalFeeMicros,
        );
      }
      const rolledMargin = evaluateCompositeRegTMargin(toMarginLegs(postRollLegs), intent.qty);
      if (!rolledMargin.ok) {
        return this.failWhatIf(
          rolledMargin.rejectCode ?? 'INVALID_ORDER_INTENT',
          rolledMargin.rejectReason ?? 'Invalid post-roll defined-risk structure',
          pre,
          estFees.totalFeeMicros,
        );
      }
      let afterTotalMargin = rolledMargin.initMarginReqMicros;
      const remainingOldQty = strat.openQty - intent.qty;
      if (remainingOldQty > 0) {
        const remMargin = evaluateCompositeRegTMargin(toMarginLegs(strat.legs), remainingOldQty);
        if (!remMargin.ok) {
          return this.failWhatIf(
            remMargin.rejectCode ?? 'INVALID_ORDER_INTENT',
            remMargin.rejectReason ?? 'Unable to compute remaining pre-roll margin',
            pre,
            estFees.totalFeeMicros,
          );
        }
        afterTotalMargin += remMargin.initMarginReqMicros;
      }
      return Promise.resolve(
        evaluateWhatIfRegTMargin({
          account: accountMarginInput,
          action: 'ROLL',
          qty: intent.qty,
          legs: validated.marginLegs,
          limitNetDebitMicros: intent.limitNetDebitMicros,
          estimatedFeeMicros: estFees.totalFeeMicros,
          releasedMarginReqMicros: beforeMargin.initMarginReqMicros,
          rollNewMarginReqMicros: afterTotalMargin,
          rollStrategyKind: 'ATOMIC_ROLL',
          rollMultiplier: validated.descriptors[0]?.multiplier ?? 100,
        }),
      );
    }

    const releasedMarginReqMicros = this.resolveClosingReleasedMarginMicros(
      intent,
      validated.marginLegs,
    );

    return Promise.resolve(
      evaluateWhatIfRegTMargin({
        account: accountMarginInput,
        action: intent.action,
        qty: intent.qty,
        legs: validated.marginLegs,
        limitNetDebitMicros: intent.limitNetDebitMicros,
        estimatedFeeMicros: estFees.totalFeeMicros,
        ...(releasedMarginReqMicros !== undefined ? { releasedMarginReqMicros } : {}),
      }),
    );
  }

  private validateClosingCapacity(intent: NormalizedOrderIntent): string | null {
    if (intent.action === 'OPEN') return null;
    const openLots = this.store.listPositionLots({
      venue: this.venue,
      assetClass: 'US_OPTION',
      status: 'OPEN',
    });
    const availableBySymbol = new Map<string, bigint>();
    for (const lot of openLots) {
      availableBySymbol.set(
        lot.symbol,
        (availableBySymbol.get(lot.symbol) ?? 0n) + lot.signedQty,
      );
    }

    const ocaCommitByGroupAndSide = new Map<string, Map<string, { sell: bigint; buy: bigint }>>();
    const nonOcaSell = new Map<string, bigint>();
    const nonOcaBuy = new Map<string, bigint>();

    for (const working of this.store.listOpenOrders(this.venue)) {
      if (working.action === 'OPEN' || working.orderId === intent.orderId) continue;
      if (intent.ocaGroupId !== undefined && working.ocaGroupId === intent.ocaGroupId) {
        // Mutually exclusive siblings inside the same OCA group share closing capacity.
        continue;
      }
      const rem = BigInt(working.qty - working.filledQty);
      if (rem <= 0n) continue;
      if (working.ocaGroupId === null) {
        for (const leg of working.legs) {
          if (!isClosingLegForAction(leg, working.action)) continue;
          const amt = rem * BigInt(leg.ratioQty);
          if (leg.side === 'sell') {
            nonOcaSell.set(leg.symbol, (nonOcaSell.get(leg.symbol) ?? 0n) + amt);
          } else {
            nonOcaBuy.set(leg.symbol, (nonOcaBuy.get(leg.symbol) ?? 0n) + amt);
          }
        }
      } else {
        let symMap = ocaCommitByGroupAndSide.get(working.ocaGroupId);
        if (symMap === undefined) {
          symMap = new Map();
          ocaCommitByGroupAndSide.set(working.ocaGroupId, symMap);
        }
        for (const leg of working.legs) {
          if (!isClosingLegForAction(leg, working.action)) continue;
          const amt = rem * BigInt(leg.ratioQty);
          const prev = symMap.get(leg.symbol) ?? { sell: 0n, buy: 0n };
          symMap.set(leg.symbol, {
            sell: leg.side === 'sell' && amt > prev.sell ? amt : prev.sell,
            buy: leg.side === 'buy' && amt > prev.buy ? amt : prev.buy,
          });
        }
      }
    }

    for (const symMap of ocaCommitByGroupAndSide.values()) {
      for (const [sym, maxCommit] of symMap.entries()) {
        if (maxCommit.sell > 0n) {
          nonOcaSell.set(sym, (nonOcaSell.get(sym) ?? 0n) + maxCommit.sell);
        }
        if (maxCommit.buy > 0n) {
          nonOcaBuy.set(sym, (nonOcaBuy.get(sym) ?? 0n) + maxCommit.buy);
        }
      }
    }

    for (const leg of intent.legs) {
      if (!isClosingLegForAction(leg, intent.action)) continue;
      const openQty = availableBySymbol.get(leg.symbol) ?? 0n;
      const needed = BigInt(intent.qty * leg.ratioQty);
      if (leg.side === 'sell') {
        const committedSell = nonOcaSell.get(leg.symbol) ?? 0n;
        if (openQty - committedSell < needed) {
          return `Insufficient open long position in ${leg.symbol} to ${intent.action}`;
        }
      } else {
        const committedBuy = nonOcaBuy.get(leg.symbol) ?? 0n;
        if (-openQty - committedBuy < needed) {
          return `Insufficient open short position in ${leg.symbol} to ${intent.action}`;
        }
      }
    }
    return null;
  }

  private rejectOrderResult(
    intent: NormalizedOrderIntent,
    code: BrokerErrorCode,
    message: string,
    retryable = false,
  ): BrokerOrderStatusResult {
    const now = intent.submittedAtUtcMs || this.nowMs();
    return {
      orderId: intent.orderId,
      clientOrderId: intent.clientOrderId,
      venueOrderId: null,
      venue: this.venue,
      state: 'REJECTED',
      qty: intent.qty,
      filledQty: 0,
      remainingQty: intent.qty,
      avgFillNetDebitMicros: null,
      revision: 1,
      updatedAtUtcMs: now,
      error: { code, message, retryable },
    };
  }

  private buildPricingLegSpecs(legs: readonly NormalizedOrderLeg[]): LivePricingLegSpec[] {
    return legs.map((leg) => ({
      symbol: leg.symbol,
      side: leg.side,
      ratioQty: leg.ratioQty,
      minTickMicros: this.describeContract(leg.symbol).minTickMicros,
    }));
  }

  public async submitOrder(
    intent: NormalizedOrderIntent,
    submitOptions?: {
      readonly metadataPayload?: Readonly<Record<string, unknown>>;
      readonly stagedExitRules?: readonly UpsertRuleV2Input[];
    },
  ): Promise<BrokerOrderStatusResult> {
    const existing = this.store.getOrderByClientOrderId(intent.clientOrderId);
    if (existing !== undefined) {
      if (existing.orderId !== intent.orderId) {
        return this.rejectOrderResult(
          intent,
          'DUPLICATE_CLIENT_ORDER_ID',
          `clientOrderId ${intent.clientOrderId} already exists for ${existing.orderId}`,
        );
      }
      return toOrderStatusResult(existing);
    }

    const validated = this.buildMarginLegsAndValidate(intent);
    if (!validated.ok) {
      return this.rejectOrderResult(intent, validated.code, validated.reason);
    }

    const evalNowMs = intent.submittedAtUtcMs || this.nowMs();

    if (
      intent.action === 'OPEN' &&
      !this.config.allowOpeningWindowForTest &&
      isOpeningAuctionWindowEt(evalNowMs)
    ) {
      return this.rejectOrderResult(
        intent,
        'STALE_OR_MISSING_QUOTES',
        OPENING_AUCTION_GUARD_MESSAGE,
        true,
      );
    }

    const closeErr = this.validateClosingCapacity(intent);
    if (closeErr !== null) {
      return this.rejectOrderResult(intent, 'INVALID_ORDER_INTENT', closeErr);
    }

    const preAccount = this.computeAccountSnapshotSync(evalNowMs);
    const whatIf = await this.whatIfMargin(intent);
    if (!whatIf.ok) {
      return this.rejectOrderResult(
        intent,
        whatIf.rejectCode ?? 'INSUFFICIENT_BUYING_POWER',
        whatIf.rejectReason ?? 'What-If margin check failed',
      );
    }

    // Reserve exact positive AvailableFunds impact for active OPEN / ROLL orders
    const reserveMicros: Micros =
      (intent.action === 'OPEN' || intent.action === 'ROLL') &&
      preAccount.availableFundsMicros > whatIf.availableFundsAfterMicros
        ? preAccount.availableFundsMicros - whatIf.availableFundsAfterMicros
        : 0n;

    const legSymbols = intent.legs.map((l) => l.symbol);
    const pinResult = this.pinOwner(`ORD:${intent.orderId}`, legSymbols);
    if (pinResult?.blocked === true) {
      return this.rejectOrderResult(
        intent,
        'VENUE_UNAVAILABLE',
        pinResult.blockReason ?? 'OPRA_PIN_LIMIT_EXCEEDED',
      );
    }

    const strategyId =
      intent.strategyId ?? (intent.action === 'OPEN' ? `strat-${intent.orderId}` : null);
    const venueOrderId = `sim-${intent.orderId}`;

    // Capture initial midpoint P_mid(t0) before submit matching
    try {
      const initialQuote = await this.pricing.priceCombo(
        intent.underlying,
        this.buildPricingLegSpecs(intent.legs),
        {
          nowWallMs: evalNowMs,
          maxQuoteAgeMs: this.config.maxQuoteAgeMs,
        },
      );
      if (initialQuote.nbbo.ok) {
        this.prevMidByOrderId.set(intent.orderId, initialQuote.nbbo.pMidMicros);
      }
    } catch {
      // Transient quote absence at submit time is tolerated; matching evaluates on pulse.
    }

    let persisted: OrderRecordV2;
    try {
      persisted = this.store.transaction(() => {
        const rawAccount = this.store.getAccount(this.accountId);
        if (rawAccount === undefined) {
          throw new Error('LOCAL_SIM_ACCOUNT_MISSING');
        }
        if (strategyId !== null) {
          const existingStrat = this.store.getStrategy(strategyId);
          if (existingStrat === undefined) {
            const multiplier = validated.descriptors[0]?.multiplier ?? 100;
            this.store.upsertStrategy({
              strategyId,
              venue: this.venue,
              strategyType: inferStrategyTypeFromLegs(validated.marginLegs, whatIf.strategyKind),
              underlying: intent.underlying,
              multiplier,
              openQty: 0,
              openNetDebitMicros: 0n,
              realizedPnlMicros: 0n,
              status: 'PENDING_OPEN',
              legs: intent.legs,
              openedAtUtcMs: evalNowMs,
              updatedAtUtcMs: evalNowMs,
            });
          }
        }

        const created = this.store.createOrder({
          orderId: intent.orderId,
          clientOrderId: intent.clientOrderId,
          venue: this.venue,
          strategyId,
          venueOrderId,
          action: intent.action,
          underlying: intent.underlying,
          qty: intent.qty,
          limitNetDebitMicros: intent.limitNetDebitMicros,
          timeInForce: intent.timeInForce,
          expireAtUtcMs: intent.expireAtUtcMs ?? null,
          ocaGroupId: intent.ocaGroupId ?? null,
          nativeConditions: intent.nativeConditions ?? null,
          routingPolicy: intent.routingPolicy,
          legs: intent.legs,
          stagedExitRules: submitOptions?.stagedExitRules ?? null,
          initialState: 'WORKING',
          submittedAtUtcMs: evalNowMs,
          metadataPayload: {
            ...(submitOptions?.metadataPayload ?? {}),
            reserveMicros: reserveMicros.toString(),
          },
        });

        this.store.upsertAccount({
          ...rawAccount,
          openOrderReserveMicros: rawAccount.openOrderReserveMicros + reserveMicros,
          updatedAtUtcMs: evalNowMs,
        });
        return created;
      });
    } catch (error) {
      this.unpinOwner(`ORD:${intent.orderId}`);
      this.prevMidByOrderId.delete(intent.orderId);
      throw error;
    }

    this.orderRemainingReserve.set(intent.orderId, reserveMicros);
    this.readyAtUtcMsByOrderId.set(intent.orderId, evalNowMs + this.config.latencyMs);
    const statusResult = toOrderStatusResult(persisted);
    this.emitEvent({
      type: 'order_status',
      occurredAtUtcMs: evalNowMs,
      order: statusResult,
      strategyId,
      account: this.computeAccountSnapshotSync(evalNowMs),
    });

    if (this.config.autoEvaluateOnSubmit && this.config.latencyMs === 0) {
      await this.evaluateWorkingOrders(evalNowMs);
      return this.getOrderStatus(intent.orderId);
    }

    return statusResult;
  }

  public replaceOrder(
    orderId: string,
    patch: { readonly limitNetDebitMicros?: Micros; readonly qty?: number },
  ): Promise<BrokerOrderStatusResult> {
    const existing = this.store.getOrder(orderId);
    if (existing === undefined) {
      throw new Error('ORDER_NOT_FOUND');
    }
    if (existing.state !== 'WORKING' && existing.state !== 'PARTIALLY_FILLED') {
      throw new Error('UNSUPPORTED_ORDER_STATE');
    }

    const now = this.nowMs();
    const nextQty = patch.qty ?? existing.qty;
    const nextLimit = patch.limitNetDebitMicros ?? existing.limitNetDebitMicros;
    if (!Number.isSafeInteger(nextQty) || nextQty <= 0 || nextQty < existing.filledQty) {
      throw new Error('INVALID_REPLACE_QTY');
    }
    const nextRemainingQty = nextQty - existing.filledQty;
    if (nextRemainingQty <= 0) {
      throw new Error('INVALID_REPLACE_QTY');
    }

    const normalizedIntent: NormalizedOrderIntent = {
      orderId: existing.orderId,
      clientOrderId: existing.clientOrderId,
      venue: existing.venue,
      ...(existing.strategyId !== null ? { strategyId: existing.strategyId } : {}),
      action: existing.action,
      underlying: existing.underlying,
      qty: nextRemainingQty,
      legs: existing.legs,
      limitNetDebitMicros: nextLimit,
      timeInForce: existing.timeInForce,
      ...(existing.expireAtUtcMs !== null ? { expireAtUtcMs: existing.expireAtUtcMs } : {}),
      ...(existing.ocaGroupId !== null ? { ocaGroupId: existing.ocaGroupId } : {}),
      ...(existing.nativeConditions !== null ? { nativeConditions: existing.nativeConditions } : {}),
      routingPolicy: existing.routingPolicy,
      submittedAtUtcMs: now,
    };

    const validated = this.buildMarginLegsAndValidate(normalizedIntent);
    if (!validated.ok) {
      throw new Error(validated.code);
    }

    const oldReserve = this.orderRemainingReserve.get(orderId) ?? 0n;
    const rawAccount = this.store.getAccount(this.accountId);
    if (rawAccount === undefined) {
      throw new Error('LOCAL_SIM_ACCOUNT_MISSING');
    }

    let nextReserve = 0n;
    if (existing.action === 'OPEN' || existing.action === 'ROLL') {
      const estFees = this.estimateOrderFeesMicros(
        existing.legs,
        validated.descriptors,
        nextRemainingQty,
        getEtDateTimeParts(now).tradeDateEt,
        existing.routingPolicy.exchangeProfile,
      );
      const baseReserve =
        rawAccount.openOrderReserveMicros >= oldReserve
          ? rawAccount.openOrderReserveMicros - oldReserve
          : 0n;
      const marginInputWithoutThisOrder = this.buildAccountMarginInputSync(now, baseReserve);
      const preWithoutThisOrder = computeBrokerAccountSnapshot(marginInputWithoutThisOrder);
      let whatIf: WhatIfMarginPreview;
      if (existing.action === 'ROLL') {
        const strat = existing.strategyId !== null ? this.store.getStrategy(existing.strategyId) : undefined;
        const postRollLegs = strat !== undefined ? computePostRollStrategyLegs(strat.legs, existing.legs) : null;
        if (strat === undefined || postRollLegs === null || strat.openQty < nextRemainingQty) {
          throw new Error('INVALID_ORDER_INTENT');
        }
        const toMarginLegs = (ls: readonly NormalizedOrderLeg[]): MarginLegSpec[] =>
          ls.map((l) => ({
            descriptor: this.describeContract(l.symbol),
            side: l.side,
            ratioQty: l.ratioQty,
          }));
        const beforeMargin = evaluateCompositeRegTMargin(toMarginLegs(strat.legs), strat.openQty);
        const rolledMargin = evaluateCompositeRegTMargin(toMarginLegs(postRollLegs), nextRemainingQty);
        const remOldQty = strat.openQty - nextRemainingQty;
        const remMargin =
          remOldQty > 0
            ? evaluateCompositeRegTMargin(toMarginLegs(strat.legs), remOldQty)
            : { ok: true, initMarginReqMicros: 0n };
        if (!beforeMargin.ok || !rolledMargin.ok || !remMargin.ok) {
          throw new Error('INVALID_ORDER_INTENT');
        }
        whatIf = evaluateWhatIfRegTMargin({
          account: marginInputWithoutThisOrder,
          action: 'ROLL',
          qty: nextRemainingQty,
          legs: validated.marginLegs,
          limitNetDebitMicros: nextLimit,
          estimatedFeeMicros: estFees.totalFeeMicros,
          releasedMarginReqMicros: beforeMargin.initMarginReqMicros,
          rollNewMarginReqMicros: rolledMargin.initMarginReqMicros + remMargin.initMarginReqMicros,
          rollStrategyKind: 'ATOMIC_ROLL',
          rollMultiplier: validated.descriptors[0]?.multiplier ?? 100,
        });
      } else {
        whatIf = evaluateWhatIfRegTMargin({
          account: marginInputWithoutThisOrder,
          action: 'OPEN',
          qty: nextRemainingQty,
          legs: validated.marginLegs,
          limitNetDebitMicros: nextLimit,
          estimatedFeeMicros: estFees.totalFeeMicros,
        });
      }
      if (!whatIf.ok) {
        throw new Error(whatIf.rejectCode ?? 'INSUFFICIENT_BUYING_POWER');
      }
      nextReserve =
        preWithoutThisOrder.availableFundsMicros > whatIf.availableFundsAfterMicros
          ? preWithoutThisOrder.availableFundsMicros - whatIf.availableFundsAfterMicros
          : 0n;
    }

    const hadPartialFill = existing.filledQty > 0;
    const segmentStartFillCount = hadPartialFill
      ? this.store.listFillsByOrder(orderId).length
      : (this.feeSegmentStartFillCountByOrderId.get(orderId) ?? 0);

    const updated = this.store.transaction(() => {
      const replaced = this.store.replaceOrder(orderId, {
        qty: nextQty,
        limitNetDebitMicros: nextLimit,
        cobAttempts: 0,
        cobBestAlpha: null,
        updatedAtUtcMs: now,
      });
      if (hadPartialFill) {
        this.store.appendOrderEvent(
          orderId,
          'REMAINDER_MODIFIED_AFTER_PARTIAL_FILL',
          replaced.state,
          {
            modifiedAfterPartialFill: true,
            segmentStartFillCount,
            reserveMicros: nextReserve.toString(),
          },
          now,
        );
      } else {
        this.store.appendOrderEvent(
          orderId,
          'ORDER_RESERVE_UPDATED',
          replaced.state,
          { reserveMicros: nextReserve.toString() },
          now,
        );
      }
      const acc = this.store.getAccount(this.accountId);
      if (acc !== undefined) {
        const nextTotalReserve = acc.openOrderReserveMicros - oldReserve + nextReserve;
        this.store.upsertAccount({
          ...acc,
          openOrderReserveMicros: nextTotalReserve > 0n ? nextTotalReserve : 0n,
          updatedAtUtcMs: now,
        });
      }
      return replaced;
    });

    this.orderRemainingReserve.set(orderId, nextReserve);
    this.readyAtUtcMsByOrderId.set(orderId, now + this.config.latencyMs);
    if (hadPartialFill) {
      this.feeSegmentStartFillCountByOrderId.set(orderId, segmentStartFillCount);
      this.pendingModifiedFeeFloorOrders.add(orderId);
    }
    this.cobTrackerByOrderId.set(orderId, {
      orderId,
      revision: updated.revision,
      attemptCount: 0,
      bestAlphaEffSeen: Number.NEGATIVE_INFINITY,
    });
    this.lastCobEvalByOrderId.delete(orderId);
    this.awaitingWsLoggedRevisionByOrderId.delete(orderId);
    this.cobTelemetryByOrderId.delete(orderId);

    const result = toOrderStatusResult(updated);
    this.emitEvent({
      type: 'order_status',
      occurredAtUtcMs: now,
      order: result,
      strategyId: updated.strategyId,
      account: this.computeAccountSnapshotSync(now),
    });
    return Promise.resolve(result);
  }

  public async cancelOrder(orderId: string): Promise<BrokerOrderStatusResult> {
    const now = this.nowMs();
    const updated = this.terminateOrderInternal(orderId, 'CANCELED', now);
    const result = toOrderStatusResult(updated);
    this.emitEvent({
      type: 'order_status',
      occurredAtUtcMs: now,
      order: result,
      strategyId: updated.strategyId,
      account: this.computeAccountSnapshotSync(now),
    });
    return Promise.resolve(result);
  }

  public async cancelAllOpenOrders(): Promise<readonly BrokerOrderStatusResult[]> {
    const out: BrokerOrderStatusResult[] = [];
    for (const order of this.store.listOpenOrders(this.venue)) {
      out.push(await this.cancelOrder(order.orderId));
    }
    return out;
  }

  private terminateOrderInternal(
    orderId: string,
    terminalState: 'CANCELED' | 'EXPIRED',
    nowUtcMs: number,
    errorOverride: NormalizedBrokerError | null = null,
  ): OrderRecordV2 {
    const existing = this.store.getOrder(orderId);
    if (existing === undefined) {
      throw new Error('ORDER_NOT_FOUND');
    }
    if (isTerminalState(existing.state)) {
      throw new Error('UNSUPPORTED_ORDER_STATE');
    }
    const reserveToRelease = this.orderRemainingReserve.get(orderId) ?? 0n;

    const updated = this.store.transaction(() => {
      const next = this.store.updateOrderState(
        orderId,
        terminalState,
        nowUtcMs,
        errorOverride !== null ? { error: errorOverride } : {},
      );
      const acc = this.store.getAccount(this.accountId);
      if (acc !== undefined && reserveToRelease > 0n) {
        const nextTotalReserve = acc.openOrderReserveMicros - reserveToRelease;
        this.store.upsertAccount({
          ...acc,
          openOrderReserveMicros: nextTotalReserve > 0n ? nextTotalReserve : 0n,
          updatedAtUtcMs: nowUtcMs,
        });
      }
      if (next.strategyId !== null) {
        const strat = this.store.getStrategy(next.strategyId);
        if (strat !== undefined && strat.status === 'PENDING_OPEN' && strat.openQty === 0) {
          this.store.upsertStrategy({
            ...strat,
            status: 'CANCELED',
            updatedAtUtcMs: nowUtcMs,
          });
        }
      }
      return next;
    });

    this.clearOrderInMemoryState(orderId);
    this.unpinOwner(`ORD:${orderId}`);
    return updated;
  }

  private clearOrderInMemoryState(orderId: string): void {
    this.orderRemainingReserve.delete(orderId);
    this.prevMidByOrderId.delete(orderId);
    this.cobTrackerByOrderId.delete(orderId);
    this.lastCobEvalByOrderId.delete(orderId);
    this.awaitingWsLoggedRevisionByOrderId.delete(orderId);
    this.cobTelemetryByOrderId.delete(orderId);
    this.feeSegmentStartFillCountByOrderId.delete(orderId);
    this.pendingModifiedFeeFloorOrders.delete(orderId);
    this.readyAtUtcMsByOrderId.delete(orderId);
  }

  public cancelOrderWithReason(
    orderId: string,
    code: BrokerErrorCode,
    message: string,
    nowUtcMs = this.nowMs(),
  ): BrokerOrderStatusResult {
    const updated = this.terminateOrderInternal(orderId, 'CANCELED', nowUtcMs, {
      code,
      message,
      retryable: false,
    });
    const result = toOrderStatusResult(updated);
    this.emitEvent({
      type: 'order_status',
      occurredAtUtcMs: nowUtcMs,
      order: result,
      strategyId: updated.strategyId,
      account: this.computeAccountSnapshotSync(nowUtcMs),
    });
    return result;
  }

  public reconcileTimeInForceExpirations(nowUtcMs = this.nowMs()): readonly BrokerOrderStatusResult[] {
    const openOrders = this.store.listOpenOrders(this.venue);
    const expiredResults: BrokerOrderStatusResult[] = [];
    for (const order of openOrders) {
      if (order.state !== 'WORKING' && order.state !== 'PARTIALLY_FILLED') {
        continue;
      }
      const gtdExpired =
        order.timeInForce === 'GTD' &&
        order.expireAtUtcMs !== null &&
        nowUtcMs >= order.expireAtUtcMs;
      const dayExpired =
        order.timeInForce === 'DAY' && isDayOrderExpired(order.submittedAtUtcMs, nowUtcMs);
      if (!gtdExpired && !dayExpired) {
        continue;
      }
      const expired = this.terminateOrderInternal(order.orderId, 'EXPIRED', nowUtcMs);
      const result = toOrderStatusResult(expired);
      this.emitEvent({
        type: 'order_status',
        occurredAtUtcMs: nowUtcMs,
        order: result,
        strategyId: expired.strategyId,
        account: this.computeAccountSnapshotSync(nowUtcMs),
      });
      expiredResults.push(result);
    }
    return expiredResults;
  }

  public getOrderStatus(orderId: string): Promise<BrokerOrderStatusResult> {
    const order = this.store.getOrder(orderId);
    if (order === undefined) {
      throw new Error('ORDER_NOT_FOUND');
    }
    return Promise.resolve(toOrderStatusResult(order));
  }

  private resolveOrderActivityNu60(
    order: OrderRecordV2,
    priced: LiveComboPricingResult,
    evalNowMs: number,
  ): number {
    if (priced.nbbo.ok && Number.isFinite(priced.nbbo.minLegTradeCount60s)) {
      return priced.nbbo.minLegTradeCount60s;
    }
    if (this.getLegTradeCount60sHook !== undefined) {
      let minVal = Number.POSITIVE_INFINITY;
      for (const leg of order.legs) {
        const externalVal = this.getLegTradeCount60sHook(leg.symbol, evalNowMs);
        if (externalVal === undefined || externalVal === null || !Number.isFinite(externalVal) || externalVal < 0) {
          return Number.NaN;
        }
        minVal = Math.min(minVal, externalVal);
      }
      return Number.isFinite(minVal) ? minVal : Number.NaN;
    }

    let minObserved = Number.POSITIVE_INFINITY;
    for (const leg of priced.legs) {
      if (leg.source === 'REST_SNAPSHOT' || leg.source === 'UNAVAILABLE') {
        return Number.NaN;
      }
      const nu60 = this.activityTracker.observeAndGetNu60(
        leg.symbol,
        leg.source,
        leg.tradeCount,
        leg.tradeTimestampMs,
        evalNowMs,
      );
      minObserved = Math.min(minObserved, nu60);
    }
    return Number.isFinite(minObserved) ? minObserved : Number.NaN;
  }

  private recomputeMarginRequirementsInternal(): {
    readonly initialMarginReqMicros: Micros;
    readonly maintenanceMarginReqMicros: Micros;
  } {
    let totalInit = 0n;
    let totalMaint = 0n;

    const openLots = this.store.listPositionLots({ venue: this.venue, status: 'OPEN' });
    const strategies = this.store.listStrategies(this.venue, ['OPEN', 'PARTIALLY_CLOSED']);

    const remainingOptionByLotId = new Map<string, bigint>();
    for (const lot of openLots) {
      if (lot.assetClass === 'US_OPTION' && lot.signedQty !== 0n) {
        remainingOptionByLotId.set(lot.lotId, lot.signedQty);
      }
      if (lot.assetClass === 'US_EQUITY' && lot.signedQty !== 0n) {
        const mark =
          this.resolveEquityMarkMicros(lot) ??
          (lot.avgNetDebitPerUnitMicros < 0n ? -lot.avgNetDebitPerUnitMicros : lot.avgNetDebitPerUnitMicros);
        const absMv = (lot.signedQty < 0n ? -lot.signedQty : lot.signedQty) * mark;
        totalInit += (absMv * BigInt(this.config.equityInitialMarginRateBps)) / 10_000n;
        const maintBps = lot.signedQty > 0n ? 2_500n : 3_000n;
        totalMaint += (absMv * maintBps) / 10_000n;
      }
    }

    const openBySymbol = new Map<string, bigint>();
    for (const l of openLots) {
      if (l.assetClass === 'US_OPTION' && l.signedQty !== 0n) {
        openBySymbol.set(l.symbol, (openBySymbol.get(l.symbol) ?? 0n) + l.signedQty);
      }
    }

    for (const strat of strategies) {
      if (strat.openQty <= 0) continue;
      // Check net option lots backing this strategy
      const stratLots = openLots.filter(
        (l) => l.strategyId === strat.strategyId && l.assetClass === 'US_OPTION' && l.signedQty !== 0n,
      );
      const netBySym = new Map<string, bigint>();
      for (const l of stratLots) {
        netBySym.set(l.symbol, (netBySym.get(l.symbol) ?? 0n) + l.signedQty);
      }
      const allLegsPresent = strat.legs.every((leg) => {
        const symQty = netBySym.get(leg.symbol) ?? 0n;
        const expected = BigInt(strat.openQty * leg.ratioQty);
        return leg.side === 'buy' ? symQty >= expected : -symQty >= expected;
      });
      if (!allLegsPresent) continue;

      const remainingToConsumeBySym = new Map<string, bigint>();
      for (const leg of strat.legs) {
        remainingToConsumeBySym.set(
          leg.symbol,
          (leg.side === 'buy' ? 1n : -1n) * BigInt(strat.openQty * leg.ratioQty),
        );
      }
      for (const l of stratLots) {
        const remConsume = remainingToConsumeBySym.get(l.symbol) ?? 0n;
        if (remConsume === 0n) continue;
        const avail = remainingOptionByLotId.get(l.lotId) ?? 0n;
        if (avail === 0n) continue;
        if ((remConsume > 0n && avail > 0n) || (remConsume < 0n && avail < 0n)) {
          const absRem = remConsume < 0n ? -remConsume : remConsume;
          const absAvail = avail < 0n ? -avail : avail;
          const used = absRem < absAvail ? absRem : absAvail;
          const nextAvail = avail > 0n ? avail - used : avail + used;
          const nextRem = remConsume > 0n ? remConsume - used : remConsume + used;
          remainingOptionByLotId.set(l.lotId, nextAvail);
          remainingToConsumeBySym.set(l.symbol, nextRem);
        }
      }

      const marginLegs: MarginLegSpec[] = strat.legs.map((leg) => ({
        descriptor: this.describeContract(leg.symbol),
        side: leg.side,
        ratioQty: leg.ratioQty,
      }));
      const stratMargin = evaluateCompositeRegTMargin(marginLegs, strat.openQty);
      if (stratMargin.ok) {
        totalInit += stratMargin.initMarginReqMicros;
        totalMaint += stratMargin.maintMarginReqMicros;
      }
    }

    // Any residual ungrouped short option lot (e.g. after single-leg early assignment on a spread)
    for (const [lotId, qty] of remainingOptionByLotId.entries()) {
      if (qty >= 0n) continue; // Long options have 0 margin requirement
      const lot = openLots.find((l) => l.lotId === lotId);
      if (lot === undefined) continue;
      const strike = lot.strikeMicros ?? 0n;
      const absQty = -qty;
      const req = strike * BigInt(lot.multiplier) * absQty;
      totalInit += req;
      totalMaint += req;
    }

    return { initialMarginReqMicros: totalInit, maintenanceMarginReqMicros: totalMaint };
  }

  private applyFillInTransaction(
    order: OrderRecordV2,
    filledQty: number,
    fillNetDebitMicros: Micros,
    projectedLegFills: readonly ProjectedLegFill[],
    occurredAtUtcMs: number,
    isClosingOverride = false,
  ): {
    readonly fillRecord: FillRecordV2;
    readonly account: AccountRecordV2;
    readonly executionEvent: BrokerExecutionFill;
  } {
    const tradeDate = getEtDateTimeParts(occurredAtUtcMs).tradeDateEt;
    const segmentStart = this.feeSegmentStartFillCountByOrderId.get(order.orderId) ?? 0;
    const allOrderFills = this.store.listFillsByOrder(order.orderId);
    const isModifiedRemainder = this.pendingModifiedFeeFloorOrders.has(order.orderId);
    const priorFills = isModifiedRemainder ? [] : allOrderFills.slice(segmentStart);
    const feeResult = computeIbkrComboExecutionFees({
      filledOrderQty: filledQty,
      legs: projectedLegFills.map((pf, idx) => {
        const desc = this.describeContract(pf.symbol);
        const priorCumulativeQty = priorFills.reduce(
          (sum, f) => sum + (f.legFills[idx]?.filledQty ?? f.filledQty * pf.ratioQty),
          0,
        );
        const priorCumulativeCommissionChargedMicros = priorFills.reduce(
          (sum, f) => sum + (f.legFills[idx]?.feeBreakdown.commissionBaseMicros ?? 0n),
          0n,
        );
        return {
          symbol: pf.symbol,
          assetClass: 'US_OPTION',
          side: pf.side,
          ratioQty: pf.ratioQty,
          multiplier: desc.multiplier,
          fillPriceMicros: pf.fillPriceMicros,
          isIndex: desc.settlementType === 'CASH',
          isModifiedRemainderAfterPartialFill: isModifiedRemainder,
          ...(priorCumulativeQty > 0 ? { priorCumulativeQty, priorCumulativeCommissionChargedMicros } : {}),
        };
      }),
      tradeDate,
      exchangeProfile: order.routingPolicy.exchangeProfile,
    });

    const executionId = this.nextId('exec');
    const brokerLegFills: BrokerExecutionLegFill[] = projectedLegFills.map((pf, idx) => ({
      symbol: pf.symbol,
      side: pf.side,
      ratioQty: pf.ratioQty,
      filledQty: filledQty * pf.ratioQty,
      fillPriceMicros: pf.fillPriceMicros,
      feeBreakdown: feeResult.legFees[idx] ?? feeResult.orderFees,
    }));

    const multiplier = this.describeContract(order.legs[0]?.symbol ?? '').multiplier;
    const cashFlowGrossMicros = -(fillNetDebitMicros * BigInt(multiplier) * BigInt(filledQty));
    const cashDeltaMicros = cashFlowGrossMicros - feeResult.orderFees.totalFeeMicros;

    const prevRemainingQty = order.qty - order.filledQty;
    const newRemainingQty = prevRemainingQty - filledQty;
    const currentOrderReserve = this.orderRemainingReserve.get(order.orderId) ?? 0n;
    const releasedOrderReserve: Micros =
      newRemainingQty === 0
        ? currentOrderReserve
        : prevRemainingQty > 0
          ? (currentOrderReserve * BigInt(filledQty)) / BigInt(prevRemainingQty)
          : 0n;
    const nextOrderReserve = currentOrderReserve - releasedOrderReserve;

    const pinsToAdd: Array<{ readonly ownerKey: string; readonly symbols: readonly string[] }> = [];
    const pinsToRemove: string[] = [];

    const result = this.store.transaction(() => {
      const rawAccount = this.store.getAccount(this.accountId);
      if (rawAccount === undefined) {
        throw new Error('LOCAL_SIM_ACCOUNT_MISSING');
      }

      let realizedGrossDeltaMicros = 0n;
      const openLotUpserts: Array<Parameters<ExecStoreV2['upsertPositionLot']>[0]> = [];
      let nextStrategy: StrategyRecordV2 | undefined;
      const extraStrategyUpserts: StrategyRecordV2[] = [];

      if (order.action === 'ROLL' && !isClosingOverride) {
        const strat = order.strategyId !== null ? this.store.getStrategy(order.strategyId) : undefined;
        const postRollLegs =
          strat !== undefined ? computePostRollStrategyLegs(strat.legs, order.legs) : null;
        if (strat === undefined || postRollLegs === null) {
          throw new Error('INVALID_ROLL_STRATEGY_STATE');
        }
        const isFullRoll = filledQty === strat.openQty;
        const targetOpenStrategyId = isFullRoll
          ? strat.strategyId
          : `${strat.strategyId}-r-${order.orderId.slice(0, 6)}`;

        const allOpenLots = this.store.listPositionLots({
          venue: this.venue,
          assetClass: 'US_OPTION',
          status: 'OPEN',
        });
        let totalReleasedCostMicros = 0n;
        let closingLegCashMicros = 0n;
        let openingLegCashMicros = 0n;
        let newOpeningTotalCostMicros = 0n;
        const closedLotIds = new Set<string>();

        for (const [legIdx, pf] of projectedLegFills.entries()) {
          const orderLeg = order.legs[legIdx];
          if (orderLeg === undefined) {
            throw new Error('ROLL_LEG_INDEX_MISMATCH');
          }
          const desc = this.describeContract(pf.symbol);
          if (
            orderLeg.positionIntent === 'buy_to_close' ||
            orderLeg.positionIntent === 'sell_to_close'
          ) {
            const wantPositiveLots = pf.side === 'sell';
            let remainingUnits = BigInt(filledQty * pf.ratioQty);
            closingLegCashMicros +=
              (pf.side === 'buy' ? -1n : 1n) *
              remainingUnits *
              BigInt(desc.multiplier) *
              pf.fillPriceMicros;

            const matching = allOpenLots
              .filter(
                (l) =>
                  l.symbol === desc.symbol &&
                  (wantPositiveLots ? l.signedQty > 0n : l.signedQty < 0n),
              )
              .sort((a, b) => {
                const sameStratA = a.strategyId === order.strategyId ? 0 : 1;
                const sameStratB = b.strategyId === order.strategyId ? 0 : 1;
                if (sameStratA !== sameStratB) return sameStratA - sameStratB;
                if (a.openedAtUtcMs !== b.openedAtUtcMs) return a.openedAtUtcMs - b.openedAtUtcMs;
                return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
              });

            for (const lot of matching) {
              if (remainingUnits <= 0n) break;
              const absLotQty = lot.signedQty < 0n ? -lot.signedQty : lot.signedQty;
              const take = remainingUnits < absLotQty ? remainingUnits : absLotQty;
              const releasedCost =
                take === absLotQty
                  ? lot.totalCostMicros
                  : (lot.totalCostMicros * take) / absLotQty;
              totalReleasedCostMicros += releasedCost;
              remainingUnits -= take;

              if (take === absLotQty) {
                closedLotIds.add(lot.lotId);
                openLotUpserts.push({
                  ...lot,
                  signedQty: 0n,
                  totalCostMicros: 0n,
                  status: 'CLOSED',
                  closedAtUtcMs: occurredAtUtcMs,
                  updatedAtUtcMs: occurredAtUtcMs,
                });
                pinsToRemove.push(`POS:${lot.lotId}`);
              } else {
                const nextSigned =
                  lot.signedQty > 0n ? lot.signedQty - take : lot.signedQty + take;
                const nextCost = lot.totalCostMicros - releasedCost;
                openLotUpserts.push({
                  ...lot,
                  signedQty: nextSigned,
                  totalCostMicros: nextCost,
                  status: 'OPEN',
                  updatedAtUtcMs: occurredAtUtcMs,
                });
              }
            }
            if (remainingUnits !== 0n) {
              throw new Error(`INSUFFICIENT_OPEN_LOTS_TO_CLOSE:${desc.symbol}`);
            }
          } else {
            const signedQty = BigInt((pf.side === 'buy' ? 1 : -1) * filledQty * pf.ratioQty);
            const avgNetDebitPerUnit = pf.side === 'buy' ? pf.fillPriceMicros : -pf.fillPriceMicros;
            const totalCostMicros = signedQty * BigInt(desc.multiplier) * pf.fillPriceMicros;
            openingLegCashMicros -= totalCostMicros;
            newOpeningTotalCostMicros += totalCostMicros;
            const lotId = `lot-${executionId}-${String(legIdx)}`;
            openLotUpserts.push({
              lotId,
              venue: this.venue,
              assetClass: 'US_OPTION',
              symbol: desc.symbol,
              underlying: order.underlying,
              signedQty,
              multiplier: desc.multiplier,
              avgNetDebitPerUnitMicros: avgNetDebitPerUnit,
              totalCostMicros,
              feesPaidMicros: 0n,
              ...(desc.expiration !== undefined ? { expiration: desc.expiration } : {}),
              ...(desc.optionType !== undefined ? { optionType: desc.optionType } : {}),
              ...(desc.strikeMicros !== undefined ? { strikeMicros: desc.strikeMicros } : {}),
              exerciseStyle: desc.exerciseStyle,
              isStandard: desc.isStandard,
              strategyId: targetOpenStrategyId,
              sourceExecutionId: executionId,
              status: 'OPEN',
              openedAtUtcMs: occurredAtUtcMs,
              updatedAtUtcMs: occurredAtUtcMs,
            });
            pinsToAdd.push({ ownerKey: `POS:${lotId}`, symbols: [desc.symbol] });
          }
        }

        if (closingLegCashMicros + openingLegCashMicros !== cashFlowGrossMicros) {
          throw new Error('LEG_FILL_CASH_INVARIANT_MISMATCH');
        }
        realizedGrossDeltaMicros = closingLegCashMicros - totalReleasedCostMicros;

        if (isFullRoll) {
          const keptCostMicros = allOpenLots
            .filter((l) => l.strategyId === strat.strategyId && !closedLotIds.has(l.lotId))
            .reduce((sum, l) => sum + l.totalCostMicros, 0n);
          const denom = BigInt(strat.multiplier) * BigInt(strat.openQty);
          const nextOpenNetDebit =
            denom > 0n ? (keptCostMicros + newOpeningTotalCostMicros) / denom : 0n;
          nextStrategy = {
            ...strat,
            legs: postRollLegs,
            openQty: strat.openQty,
            openNetDebitMicros: nextOpenNetDebit,
            realizedPnlMicros: strat.realizedPnlMicros + realizedGrossDeltaMicros,
            status: 'OPEN',
            updatedAtUtcMs: occurredAtUtcMs,
          };
        } else {
          const nextOldQty = Math.max(0, strat.openQty - filledQty);
          nextStrategy = {
            ...strat,
            openQty: nextOldQty,
            realizedPnlMicros: strat.realizedPnlMicros + realizedGrossDeltaMicros,
            status: nextOldQty === 0 ? 'CLOSED' : 'PARTIALLY_CLOSED',
            updatedAtUtcMs: occurredAtUtcMs,
          };
          const childDenom = BigInt(strat.multiplier) * BigInt(filledQty);
          const childOpenNetDebit =
            childDenom > 0n ? newOpeningTotalCostMicros / childDenom : 0n;
          extraStrategyUpserts.push({
            strategyId: targetOpenStrategyId,
            venue: strat.venue,
            strategyType: strat.strategyType,
            underlying: strat.underlying,
            multiplier: strat.multiplier,
            openQty: filledQty,
            openNetDebitMicros: childOpenNetDebit,
            realizedPnlMicros: 0n,
            status: 'OPEN',
            legs: postRollLegs,
            openedAtUtcMs: occurredAtUtcMs,
            updatedAtUtcMs: occurredAtUtcMs,
          });
        }
      } else if (order.action === 'OPEN' && !isClosingOverride) {
        for (const [legIdx, pf] of projectedLegFills.entries()) {
          const desc = this.describeContract(pf.symbol);
          const signedQty = BigInt((pf.side === 'buy' ? 1 : -1) * filledQty * pf.ratioQty);
          const avgNetDebitPerUnit = pf.side === 'buy' ? pf.fillPriceMicros : -pf.fillPriceMicros;
          const totalCostMicros = signedQty * BigInt(desc.multiplier) * pf.fillPriceMicros;
          const lotId = `lot-${executionId}-${String(legIdx)}`;
          openLotUpserts.push({
            lotId,
            venue: this.venue,
            assetClass: 'US_OPTION',
            symbol: desc.symbol,
            underlying: order.underlying,
            signedQty,
            multiplier: desc.multiplier,
            avgNetDebitPerUnitMicros: avgNetDebitPerUnit,
            totalCostMicros,
            feesPaidMicros: 0n,
            ...(desc.expiration !== undefined ? { expiration: desc.expiration } : {}),
            ...(desc.optionType !== undefined ? { optionType: desc.optionType } : {}),
            ...(desc.strikeMicros !== undefined ? { strikeMicros: desc.strikeMicros } : {}),
            exerciseStyle: desc.exerciseStyle,
            isStandard: desc.isStandard,
            strategyId: order.strategyId,
            sourceExecutionId: executionId,
            status: 'OPEN',
            openedAtUtcMs: occurredAtUtcMs,
            updatedAtUtcMs: occurredAtUtcMs,
          });
          pinsToAdd.push({ ownerKey: `POS:${lotId}`, symbols: [desc.symbol] });
        }
      } else {
        // CLOSE / REDUCE FIFO matching on open US_OPTION lots
        const allOpenLots = this.store.listPositionLots({
          venue: this.venue,
          assetClass: 'US_OPTION',
          status: 'OPEN',
        });
        let totalReleasedCostMicros = 0n;
        let totalLegCloseCashMicros = 0n;

        for (const pf of projectedLegFills) {
          const desc = this.describeContract(pf.symbol);
          const wantPositiveLots = pf.side === 'sell';
          let remainingUnits = BigInt(filledQty * pf.ratioQty);
          totalLegCloseCashMicros +=
            (pf.side === 'buy' ? -1n : 1n) * remainingUnits * BigInt(desc.multiplier) * pf.fillPriceMicros;

          const matching = allOpenLots
            .filter(
              (l) =>
                l.symbol === desc.symbol &&
                (wantPositiveLots ? l.signedQty > 0n : l.signedQty < 0n),
            )
            .sort((a, b) => {
              const sameStratA = a.strategyId === order.strategyId ? 0 : 1;
              const sameStratB = b.strategyId === order.strategyId ? 0 : 1;
              if (sameStratA !== sameStratB) return sameStratA - sameStratB;
              if (a.openedAtUtcMs !== b.openedAtUtcMs) return a.openedAtUtcMs - b.openedAtUtcMs;
              return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
            });

          for (const lot of matching) {
            if (remainingUnits <= 0n) break;
            const absLotQty = lot.signedQty < 0n ? -lot.signedQty : lot.signedQty;
            const take = remainingUnits < absLotQty ? remainingUnits : absLotQty;
            const releasedCost =
              take === absLotQty
                ? lot.totalCostMicros
                : (lot.totalCostMicros * take) / absLotQty;
            totalReleasedCostMicros += releasedCost;
            remainingUnits -= take;

            if (take === absLotQty) {
              openLotUpserts.push({
                ...lot,
                signedQty: 0n,
                totalCostMicros: 0n,
                status: 'CLOSED',
                closedAtUtcMs: occurredAtUtcMs,
                updatedAtUtcMs: occurredAtUtcMs,
              });
              pinsToRemove.push(`POS:${lot.lotId}`);
            } else {
              const nextSigned = lot.signedQty > 0n ? lot.signedQty - take : lot.signedQty + take;
              const nextCost = lot.totalCostMicros - releasedCost;
              openLotUpserts.push({
                ...lot,
                signedQty: nextSigned,
                totalCostMicros: nextCost,
                status: 'OPEN',
                updatedAtUtcMs: occurredAtUtcMs,
              });
            }
          }

          if (remainingUnits !== 0n) {
            throw new Error(`INSUFFICIENT_OPEN_LOTS_TO_CLOSE:${desc.symbol}`);
          }
        }

        if (totalLegCloseCashMicros !== cashFlowGrossMicros) {
          throw new Error('LEG_FILL_CASH_INVARIANT_MISMATCH');
        }
        realizedGrossDeltaMicros = cashFlowGrossMicros - totalReleasedCostMicros;
      }

      if (nextStrategy === undefined && order.strategyId !== null) {
        const strat = this.store.getStrategy(order.strategyId);
        if (strat !== undefined) {
          if (order.action === 'OPEN' && !isClosingOverride) {
            const prevTotalCostPerUnit = strat.openNetDebitMicros * BigInt(strat.openQty);
            const nextOpenQty = strat.openQty + filledQty;
            const nextOpenNetDebit =
              nextOpenQty > 0
                ? (prevTotalCostPerUnit + fillNetDebitMicros * BigInt(filledQty)) / BigInt(nextOpenQty)
                : 0n;
            nextStrategy = {
              ...strat,
              openQty: nextOpenQty,
              openNetDebitMicros: nextOpenNetDebit,
              status: 'OPEN',
              updatedAtUtcMs: occurredAtUtcMs,
            };
          } else {
            const nextOpenQty = Math.max(0, strat.openQty - filledQty);
            nextStrategy = {
              ...strat,
              openQty: nextOpenQty,
              realizedPnlMicros: strat.realizedPnlMicros + realizedGrossDeltaMicros,
              status: nextOpenQty === 0 ? 'CLOSED' : 'PARTIALLY_CLOSED',
              updatedAtUtcMs: occurredAtUtcMs,
            };
          }
        }
      }

      const armStagedRules: UpsertRuleV2Input[] =
        order.action === 'OPEN' &&
        !isClosingOverride &&
        newRemainingQty === 0 &&
        order.stagedExitRules !== null &&
        order.stagedExitRules.length > 0 &&
        order.stagedRulesArmedAtUtcMs === null
          ? order.stagedExitRules.map((stagedRule) => ({
              ...stagedRule,
              venue: this.venue,
              strategyId: order.strategyId ?? stagedRule.strategyId,
              legs: nextStrategy?.legs ?? order.legs,
              underlying: order.underlying,
              nowUtcMs: occurredAtUtcMs,
            }))
          : [];
      for (const stagedRule of armStagedRules) {
        if (stagedRule.enabled) {
          pinsToAdd.push({
            ownerKey: `RULE:${stagedRule.ruleId}`,
            symbols: stagedRule.legs.map((l) => l.symbol),
          });
        }
      }

      const fillRecord = this.store.recordFillAndApplyLots({
        executionId,
        orderId: order.orderId,
        filledQty,
        fillNetDebitMicros,
        fees: feeResult.orderFees,
        legFills: brokerLegFills,
        occurredAtUtcMs,
        upsertLots: openLotUpserts,
        ...(nextStrategy !== undefined ? { strategyUpdate: nextStrategy } : {}),
        ...(extraStrategyUpserts.length > 0 ? { extraStrategyUpserts } : {}),
        ...(armStagedRules.length > 0 ? { armStagedRules } : {}),
      });

      const canceledOcaRecords =
        order.ocaGroupId !== null
          ? this.store.listOcaCanceledSiblingsForExecution(executionId, this.venue)
          : [];
      let ocaReleasedReserve = 0n;
      for (const sib of canceledOcaRecords) {
        ocaReleasedReserve += this.orderRemainingReserve.get(sib.order.orderId) ?? sib.reserveReleasedMicros;
      }

      const marginReqs = this.recomputeMarginRequirementsInternal();
      const rawAfterSelf =
        rawAccount.openOrderReserveMicros >= releasedOrderReserve
          ? rawAccount.openOrderReserveMicros - releasedOrderReserve
          : 0n;
      const nextReserveTotal =
        rawAfterSelf >= ocaReleasedReserve ? rawAfterSelf - ocaReleasedReserve : 0n;

      const updatedAccount: AccountRecordV2 = {
        accountId: rawAccount.accountId,
        venue: rawAccount.venue,
        cashBalanceMicros: rawAccount.cashBalanceMicros + cashDeltaMicros,
        initialMarginReqMicros: marginReqs.initialMarginReqMicros,
        maintenanceMarginReqMicros: marginReqs.maintenanceMarginReqMicros,
        openOrderReserveMicros: nextReserveTotal,
        updatedAtUtcMs: occurredAtUtcMs,
      };
      this.store.upsertAccount(updatedAccount);

      return {
        fillRecord,
        account: updatedAccount,
        canceledOcaRecords,
      };
    });

    this.pendingModifiedFeeFloorOrders.delete(order.orderId);
    if (newRemainingQty === 0) {
      this.clearOrderInMemoryState(order.orderId);
      this.unpinOwner(`ORD:${order.orderId}`);
    } else {
      this.orderRemainingReserve.set(order.orderId, nextOrderReserve);
    }

    for (const sib of result.canceledOcaRecords) {
      this.clearOrderInMemoryState(sib.order.orderId);
      this.unpinOwner(`ORD:${sib.order.orderId}`);
    }

    for (const p of pinsToAdd) {
      this.pinOwner(p.ownerKey, p.symbols);
    }
    for (const ownerKey of pinsToRemove) {
      this.unpinOwner(ownerKey);
    }

    const executionEvent: BrokerExecutionFill = {
      executionId: result.fillRecord.executionId,
      orderId: result.fillRecord.orderId,
      clientOrderId: result.fillRecord.clientOrderId,
      venue: result.fillRecord.venue,
      occurredAtUtcMs: result.fillRecord.occurredAtUtcMs,
      filledQty: result.fillRecord.filledQty,
      fillNetDebitMicros: result.fillRecord.fillNetDebitMicros,
      fees: result.fillRecord.fees,
      legFills: result.fillRecord.legFills,
    };

    const refreshedOrder = this.store.getOrder(order.orderId);
    const acctSnapshot = this.computeAccountSnapshotSync(occurredAtUtcMs);
    this.emitEvent({
      type: 'fill',
      occurredAtUtcMs,
      fill: executionEvent,
      ...(refreshedOrder !== undefined ? { order: toOrderStatusResult(refreshedOrder) } : {}),
      strategyId: order.strategyId,
      account: acctSnapshot,
    });
    for (const sib of result.canceledOcaRecords) {
      this.emitEvent({
        type: 'order_status',
        occurredAtUtcMs,
        order: toOrderStatusResult(sib.order),
        strategyId: sib.order.strategyId,
        account: acctSnapshot,
      });
    }

    return { fillRecord: result.fillRecord, account: result.account, executionEvent };
  }

  public async evaluateWorkingOrders(
    nowUtcMs?: number,
  ): Promise<readonly BrokerExecutionFill[]> {
    const evalNowMs = nowUtcMs ?? this.nowMs();
    const openOrders = this.store.listOpenOrders(this.venue);
    const producedFills: BrokerExecutionFill[] = [];

    for (const staleOrder of openOrders) {
      const order = this.store.getOrder(staleOrder.orderId);
      if (order === undefined || (order.state !== 'WORKING' && order.state !== 'PARTIALLY_FILLED')) {
        continue;
      }

      if (
        order.timeInForce === 'GTD' &&
        order.expireAtUtcMs !== null &&
        evalNowMs >= order.expireAtUtcMs
      ) {
        const expired = this.terminateOrderInternal(order.orderId, 'EXPIRED', evalNowMs);
        this.emitEvent({
          type: 'order_status',
          occurredAtUtcMs: evalNowMs,
          order: toOrderStatusResult(expired),
          strategyId: expired.strategyId,
          account: this.computeAccountSnapshotSync(evalNowMs),
        });
        continue;
      }

      if (order.timeInForce === 'DAY' && isDayOrderExpired(order.submittedAtUtcMs, evalNowMs)) {
        const expired = this.terminateOrderInternal(order.orderId, 'EXPIRED', evalNowMs);
        this.emitEvent({
          type: 'order_status',
          occurredAtUtcMs: evalNowMs,
          order: toOrderStatusResult(expired),
          strategyId: expired.strategyId,
          account: this.computeAccountSnapshotSync(evalNowMs),
        });
        continue;
      }

      const readyAtMs =
        this.readyAtUtcMsByOrderId.get(order.orderId) ??
        order.updatedAtUtcMs + this.config.latencyMs;
      if (evalNowMs < readyAtMs) {
        const priorAttempt = this.cobTrackerByOrderId.get(order.orderId);
        this.publishCobTelemetry(
          order.orderId,
          {
            alpha: null,
            alphaEff: null,
            x0: null,
            pFill: null,
            qAvail: null,
            attemptCount: priorAttempt !== undefined && priorAttempt.attemptCount > 0 ? priorAttempt.attemptCount : null,
            revision: order.revision,
            queueState: 'QUEUED_LATENCY',
            matchingPolicy: order.routingPolicy.matchingPolicy,
            updatedAtUtcMs: evalNowMs,
          },
          evalNowMs,
        );
        continue;
      }

      const priced = await this.pricing.priceCombo(
        order.underlying,
        this.buildPricingLegSpecs(order.legs),
        {
          nowWallMs: evalNowMs,
          maxQuoteAgeMs: this.config.maxQuoteAgeMs,
        },
      );

      if (!priced.nbbo.ok) {
        if (order.timeInForce === 'IOC') {
          const canceled = this.terminateOrderInternal(order.orderId, 'CANCELED', evalNowMs);
          this.emitEvent({
            type: 'order_status',
            occurredAtUtcMs: evalNowMs,
            order: toOrderStatusResult(canceled),
            strategyId: canceled.strategyId,
            account: this.computeAccountSnapshotSync(evalNowMs),
          });
        } else {
          this.publishCobTelemetry(
            order.orderId,
            {
              alpha: null,
              alphaEff: null,
              x0: null,
              pFill: null,
              qAvail: null,
              attemptCount: null,
              revision: order.revision,
              queueState: 'NBBO_UNAVAILABLE',
              matchingPolicy: order.routingPolicy.matchingPolicy,
              updatedAtUtcMs: evalNowMs,
            },
            evalNowMs,
          );
        }
        continue;
      }

      const remainingQty = order.qty - order.filledQty;
      if (remainingQty <= 0) continue;

      const policy = order.routingPolicy.matchingPolicy;
      if (policy === 'STRICT_NATURAL') {
        const match = evaluateStrictNaturalMatch({
          remainingQty,
          limitNetDebitMicros: order.limitNetDebitMicros,
          nbbo: priced.nbbo,
          ...(order.routingPolicy.maxSlippageMicros !== undefined
            ? { epsSlipMicros: order.routingPolicy.maxSlippageMicros }
            : {}),
          ...(order.routingPolicy.comboTickMicros !== undefined
            ? { comboTickMicros: order.routingPolicy.comboTickMicros }
            : {}),
        });
        if (!match.ok || !match.filled || match.fillNetDebitMicros === null || match.fillQty <= 0) {
          if (order.timeInForce === 'IOC') {
            const canceled = this.terminateOrderInternal(order.orderId, 'CANCELED', evalNowMs);
            this.emitEvent({
              type: 'order_status',
              occurredAtUtcMs: evalNowMs,
              order: toOrderStatusResult(canceled),
              strategyId: canceled.strategyId,
              account: this.computeAccountSnapshotSync(evalNowMs),
            });
          } else {
            const rawAlpha = computeComboAlpha(priced.nbbo, order.limitNetDebitMicros);
            this.publishCobTelemetry(
              order.orderId,
              {
                alpha: Number.isFinite(rawAlpha) ? rawAlpha : null,
                alphaEff: null,
                x0: null,
                pFill: null,
                qAvail: priced.nbbo.qAvail,
                attemptCount: null,
                revision: order.revision,
                queueState: 'STRICT_NATURAL_WAITING',
                matchingPolicy: 'STRICT_NATURAL',
                updatedAtUtcMs: evalNowMs,
              },
              evalNowMs,
            );
          }
          continue;
        }
        const applied = this.applyFillInTransaction(
          order,
          match.fillQty,
          match.fillNetDebitMicros,
          match.legFills,
          evalNowMs,
        );
        producedFills.push(applied.executionEvent);
        continue;
      }

      // CALIBRATED_COB matching
      const prevMidMicros = this.prevMidByOrderId.get(order.orderId) ?? priced.nbbo.pMidMicros;
      const prevAttemptState = this.cobTrackerByOrderId.get(order.orderId) ?? null;
      const nbboKey = `${String(order.revision)}:${String(priced.nbbo.pPassMicros)}:${String(priced.nbbo.pNatMicros)}:${String(priced.nbbo.qAvail)}`;
      const minLegTradeCount60s = this.resolveOrderActivityNu60(order, priced, evalNowMs);
      if (!Number.isFinite(minLegTradeCount60s)) {
        let obsAlpha: number | null = null;
        let obsAlphaEff: number | null = null;
        const hasRestSnapshot = priced.legs.some((leg) => leg.source === 'REST_SNAPSHOT');
        if (hasRestSnapshot && this.getLegTradeCount60sHook === undefined) {
          const alpha = computeComboAlpha(priced.nbbo, order.limitNetDebitMicros);
          const rawDiff = priced.nbbo.pMidMicros - prevMidMicros;
          const posDiff = rawDiff > 0n ? Number(rawDiff) : 0;
          const denom = Math.max(10_000, Number(priced.nbbo.wComboMicros));
          const adverseDrift = Math.min(0.25, posDiff / denom);
          const alphaEff = alpha - (COB_LATENCY_DELTA_0 + adverseDrift);
          obsAlpha = Number.isFinite(alpha) ? alpha : null;
          obsAlphaEff = Number.isFinite(alphaEff) ? alphaEff : null;
          const nextAttemptState = advanceCobAttemptTracker(
            prevAttemptState,
            order.orderId,
            order.revision,
            alphaEff,
          );
          this.prevMidByOrderId.set(order.orderId, priced.nbbo.pMidMicros);

          const comboTick =
            order.routingPolicy.comboTickMicros ??
            (priced.nbbo.legs.length >= 2
              ? DEFAULT_COMBO_OPRA_TICK_MICROS
              : (priced.nbbo.legs[0]?.minTickMicros ?? 10_000n));
          if (
            alphaEff >= 1.0 &&
            remainingQty <= priced.nbbo.qAvail &&
            comboTick > 0n &&
            nextAttemptState !== null
          ) {
            const roundedLimit = roundToTickMicros(order.limitNetDebitMicros, comboTick, 'FLOOR');
            const fillNetDebitMicros =
              roundedLimit >= priced.nbbo.pNatMicros ? priced.nbbo.pNatMicros : roundedLimit;
            const legFills = projectComboNetDebitToLegFills(
              priced.nbbo.legs,
              fillNetDebitMicros,
              comboTick,
            );
            if (legFills !== null) {
              this.cobTrackerByOrderId.set(order.orderId, nextAttemptState);
              const applied = this.applyFillInTransaction(
                order,
                remainingQty,
                fillNetDebitMicros,
                legFills,
                evalNowMs,
              );
              producedFills.push(applied.executionEvent);
              continue;
            }
          }

          if (this.awaitingWsLoggedRevisionByOrderId.get(order.orderId) !== order.revision) {
            this.store.appendOrderEvent(
              order.orderId,
              'AWAITING_WS_ACTIVITY',
              order.state,
              {
                reason: 'AWAITING_WS_ACTIVITY',
                alpha,
                alphaEff,
              },
              evalNowMs,
            );
            this.awaitingWsLoggedRevisionByOrderId.set(order.orderId, order.revision);
          }
        }

        if (order.timeInForce === 'IOC') {
          const canceled = this.terminateOrderInternal(order.orderId, 'CANCELED', evalNowMs);
          this.emitEvent({
            type: 'order_status',
            occurredAtUtcMs: evalNowMs,
            order: toOrderStatusResult(canceled),
            strategyId: canceled.strategyId,
            account: this.computeAccountSnapshotSync(evalNowMs),
          });
        } else {
          this.publishCobTelemetry(
            order.orderId,
            {
              alpha: obsAlpha,
              alphaEff: obsAlphaEff,
              x0: null,
              pFill: null,
              qAvail: priced.nbbo.qAvail,
              attemptCount: null,
              revision: order.revision,
              queueState: 'AWAITING_WS_ACTIVITY',
              matchingPolicy: 'CALIBRATED_COB',
              updatedAtUtcMs: evalNowMs,
            },
            evalNowMs,
          );
        }
        continue;
      }

      this.awaitingWsLoggedRevisionByOrderId.delete(order.orderId);

      const preAlpha = computeComboAlpha(priced.nbbo, order.limitNetDebitMicros);
      const rawDiffPre = priced.nbbo.pMidMicros - prevMidMicros;
      const posDiffPre = rawDiffPre > 0n ? Number(rawDiffPre) : 0;
      const denomPre = Math.max(10_000, Number(priced.nbbo.wComboMicros));
      const adverseDriftPre = Math.min(0.25, posDiffPre / denomPre);
      const preAlphaEff = preAlpha - (COB_LATENCY_DELTA_0 + adverseDriftPre);
      const deterministicNaturalCross = preAlphaEff >= 1.0 && remainingQty <= priced.nbbo.qAvail;

      if (order.timeInForce !== 'IOC' && !deterministicNaturalCross) {
        const lastEval = this.lastCobEvalByOrderId.get(order.orderId);
        if (
          lastEval !== undefined &&
          lastEval.nbboKey === nbboKey &&
          evalNowMs - lastEval.tsMs < COB_MIN_RETRY_COOLDOWN_MS
        ) {
          continue;
        }
      }

      this.lastCobEvalByOrderId.set(order.orderId, { tsMs: evalNowMs, nbboKey });

      const cobResult = evaluateCalibratedCobMatch({
        orderId: order.orderId,
        revision: order.revision,
        remainingQty,
        limitNetDebitMicros: order.limitNetDebitMicros,
        nbbo: priced.nbbo,
        minLegTradeCount60s,
        prevMidMicros,
        prevAttemptState,
        rngState: this.rngState,
        ...(order.routingPolicy.comboTickMicros !== undefined
          ? { comboTickMicros: order.routingPolicy.comboTickMicros }
          : {}),
      });

      this.rngState = cobResult.nextRngState;
      this.prevMidByOrderId.set(order.orderId, priced.nbbo.pMidMicros);
      if (cobResult.nextAttemptState !== null) {
        this.cobTrackerByOrderId.set(order.orderId, cobResult.nextAttemptState);
        if (!cobResult.filled) {
          const shouldLogCobMiss =
            cobResult.nextAttemptState.attemptCount === 1 ||
            prevAttemptState === null ||
            cobResult.nextAttemptState.bestAlphaEffSeen > prevAttemptState.bestAlphaEffSeen + 1e-12;
          if (shouldLogCobMiss) {
            this.store.appendOrderEvent(
              order.orderId,
              'COB_ATTEMPT_MISSED',
              order.state,
              {
                attemptCount: cobResult.nextAttemptState.attemptCount,
                bestAlphaEffSeen: Number.isFinite(cobResult.nextAttemptState.bestAlphaEffSeen)
                  ? cobResult.nextAttemptState.bestAlphaEffSeen
                  : null,
                pFill: cobResult.pFill,
                alphaEff: cobResult.alphaEff,
              },
              evalNowMs,
            );
          }
        }
      }

      if (
        !cobResult.ok ||
        !cobResult.filled ||
        cobResult.fillNetDebitMicros === null ||
        cobResult.fillQty <= 0
      ) {
        if (order.timeInForce === 'IOC') {
          const canceled = this.terminateOrderInternal(order.orderId, 'CANCELED', evalNowMs);
          this.emitEvent({
            type: 'order_status',
            occurredAtUtcMs: evalNowMs,
            order: toOrderStatusResult(canceled),
            strategyId: canceled.strategyId,
            account: this.computeAccountSnapshotSync(evalNowMs),
          });
        } else {
          this.publishCobTelemetry(
            order.orderId,
            {
              alpha: Number.isFinite(cobResult.alpha) ? cobResult.alpha : null,
              alphaEff: Number.isFinite(cobResult.alphaEff) ? cobResult.alphaEff : null,
              x0: Number.isFinite(cobResult.x0) ? cobResult.x0 : null,
              pFill: Number.isFinite(cobResult.pFill) ? cobResult.pFill : null,
              qAvail: priced.nbbo.qAvail,
              attemptCount: cobResult.attemptCount > 0 ? cobResult.attemptCount : null,
              revision: order.revision,
              queueState: 'COB_EVALUATED',
              matchingPolicy: 'CALIBRATED_COB',
              updatedAtUtcMs: evalNowMs,
            },
            evalNowMs,
          );
        }
        continue;
      }

      const applied = this.applyFillInTransaction(
        order,
        cobResult.fillQty,
        cobResult.fillNetDebitMicros,
        cobResult.legFills,
        evalNowMs,
      );
      if (this.store.getOrder(order.orderId)?.state === 'PARTIALLY_FILLED' && cobResult.nextAttemptState !== null) {
        this.store.updateOrderState(order.orderId, 'PARTIALLY_FILLED', evalNowMs, {
          cobAttempts: cobResult.nextAttemptState.attemptCount,
          cobBestAlpha: Number.isFinite(cobResult.nextAttemptState.bestAlphaEffSeen)
            ? cobResult.nextAttemptState.bestAlphaEffSeen
            : null,
        });
      }
      if (order.timeInForce === 'IOC' && cobResult.fillQty < remainingQty) {
        this.terminateOrderInternal(order.orderId, 'CANCELED', evalNowMs);
      } else if (cobResult.fillQty < remainingQty) {
        this.publishCobTelemetry(
          order.orderId,
          {
            alpha: Number.isFinite(cobResult.alpha) ? cobResult.alpha : null,
            alphaEff: Number.isFinite(cobResult.alphaEff) ? cobResult.alphaEff : null,
            x0: Number.isFinite(cobResult.x0) ? cobResult.x0 : null,
            pFill: Number.isFinite(cobResult.pFill) ? cobResult.pFill : null,
            qAvail: priced.nbbo.qAvail,
            attemptCount: cobResult.attemptCount > 0 ? cobResult.attemptCount : null,
            revision: order.revision,
            queueState: 'COB_EVALUATED',
            matchingPolicy: 'CALIBRATED_COB',
            updatedAtUtcMs: evalNowMs,
          },
          evalNowMs,
        );
      }
      producedFills.push(applied.executionEvent);
    }

    return producedFills;
  }

  public getOrderCobTelemetry(orderId: string): CobTelemetryDto | undefined {
    return this.cobTelemetryByOrderId.get(orderId);
  }

  private publishCobTelemetry(
    orderId: string,
    next: CobTelemetryDto,
    occurredAtUtcMs: number,
  ): void {
    const prev = this.cobTelemetryByOrderId.get(orderId);
    const floatChanged = (a: number | null, b: number | null): boolean =>
      (a === null) !== (b === null) || (a !== null && b !== null && Math.abs(a - b) > 1e-6);
    const shouldEmit =
      prev === undefined ||
      prev.queueState !== next.queueState ||
      prev.attemptCount !== next.attemptCount ||
      prev.revision !== next.revision ||
      floatChanged(prev.pFill, next.pFill) ||
      floatChanged(prev.alphaEff, next.alphaEff);
    this.cobTelemetryByOrderId.set(orderId, next);
    if (!shouldEmit) return;
    this.emitEvent({
      type: 'order_cob_tick',
      occurredAtUtcMs,
      orderId,
      cobTelemetry: next,
      account: this.computeAccountSnapshotSync(occurredAtUtcMs),
    });
  }

  /**
   * Executes a forced liquidation order (used by Pin Risk auto-liquidation before 15:45 ET).
   */
  public executeSystemCloseOrder(input: ForceCloseStrategyInput): BrokerExecutionFill {
    const orderId = this.nextId('liq');
    const clientOrderId = `qot_liq_${orderId}`;
    const strategy = this.store.getStrategy(input.strategyId);
    const underlying =
      strategy?.underlying ??
      parseOccSymbol(input.legs[0]?.symbol ?? '')?.underlying ??
      'UNKNOWN';

    const order = this.store.transaction(() =>
      this.store.createOrder({
        orderId,
        clientOrderId,
        venue: this.venue,
        strategyId: input.strategyId,
        venueOrderId: `sim-${orderId}`,
        action: 'CLOSE',
        underlying,
        qty: input.qty,
        limitNetDebitMicros: input.fillNetDebitMicros,
        timeInForce: 'IOC',
        routingPolicy: {
          matchingPolicy: 'STRICT_NATURAL',
          algorithm: 'ADAPTIVE_URGENT',
          exchangeProfile: this.config.exchangeProfile,
        },
        legs: input.legs,
        initialState: 'WORKING',
        submittedAtUtcMs: input.occurredAtUtcMs,
      }),
    );

    const applied = this.applyFillInTransaction(
      order,
      input.qty,
      input.fillNetDebitMicros,
      input.legFills,
      input.occurredAtUtcMs,
      true,
    );
    return applied.executionEvent;
  }

  public settleOptionLotCash(input: SettleOptionCashInput): void {
    this.store.transaction(() => {
      const lot = this.store.getPositionLot(input.lotId);
      if (lot === undefined || lot.status !== 'OPEN' || lot.assetClass !== 'US_OPTION' || lot.signedQty === 0n) {
        return;
      }
      const absQty = lot.signedQty < 0n ? -lot.signedQty : lot.signedQty;
      const sign = lot.signedQty > 0n ? 1n : -1n;
      const cashDeltaMicros = sign * absQty * BigInt(lot.multiplier) * input.intrinsicPerShareMicros;
      const realizedGrossDeltaMicros = cashDeltaMicros - lot.totalCostMicros;

      this.store.upsertPositionLot({
        ...lot,
        signedQty: 0n,
        totalCostMicros: 0n,
        status: input.nextStatus,
        closedAtUtcMs: input.occurredAtUtcMs,
        updatedAtUtcMs: input.occurredAtUtcMs,
      });

      if (lot.strategyId !== null) {
        const strat = this.store.getStrategy(lot.strategyId);
        if (strat !== undefined) {
          this.updateStrategyOnLotSettlementInternal(strat, lot, absQty, realizedGrossDeltaMicros, input.occurredAtUtcMs);
        }
      }

      const rawAcc = this.store.getAccount(this.accountId);
      if (rawAcc !== undefined) {
        const reqs = this.recomputeMarginRequirementsInternal();
        this.store.upsertAccount({
          ...rawAcc,
          cashBalanceMicros: rawAcc.cashBalanceMicros + cashDeltaMicros,
          initialMarginReqMicros: reqs.initialMarginReqMicros,
          maintenanceMarginReqMicros: reqs.maintenanceMarginReqMicros,
          updatedAtUtcMs: input.occurredAtUtcMs,
        });
      }
    });

    this.unpinOwner(`POS:${input.lotId}`);
    this.emitEvent({
      type: 'expiration_settlement',
      occurredAtUtcMs: input.occurredAtUtcMs,
      account: this.computeAccountSnapshotSync(input.occurredAtUtcMs),
    });
  }

  public settleOptionLotPhysical(input: SettleOptionPhysicalInput): PositionLotRecordV2 | null {
    const createdEquityLot = this.store.transaction<PositionLotRecordV2 | null>(() => {
      const lot = this.store.getPositionLot(input.lotId);
      if (lot === undefined || lot.status !== 'OPEN' || lot.assetClass !== 'US_OPTION' || lot.signedQty === 0n) {
        return null;
      }
      const absQty = lot.signedQty < 0n ? -lot.signedQty : lot.signedQty;
      const callPutSign = lot.optionType === 'P' ? -1n : 1n;
      const equitySignedQty = callPutSign * lot.signedQty * BigInt(lot.multiplier);
      const absEquityQty = equitySignedQty < 0n ? -equitySignedQty : equitySignedQty;
      const tradeDate = getEtDateTimeParts(input.occurredAtUtcMs).tradeDateEt;
      const eqSide = equitySignedQty > 0n ? 'buy' : 'sell';

      const eqFees = computeIbkrLegExecutionFees({
        symbol: lot.underlying,
        assetClass: 'US_EQUITY',
        side: eqSide,
        quantity: Number(absEquityQty),
        multiplier: 1,
        fillPriceMicros: input.strikeMicros,
        tradeDate,
        isExerciseOrAssignment: true,
      });

      const equityLotId = this.nextId('eq');
      const assigned = this.store.assignOptionLotToEquity({
        optionLotId: lot.lotId,
        nextOptionStatus: input.nextStatus,
        equityLotId,
        equitySignedQty,
        strikeMicros: input.strikeMicros,
        equityFeesMicros: eqFees.totalFeeMicros,
        occurredAtUtcMs: input.occurredAtUtcMs,
      });

      const equityCashFlow = -(equitySignedQty * input.strikeMicros);
      const dividendCashFlow =
        input.dividendDebitPerShareMicros !== undefined && input.dividendDebitPerShareMicros > 0n
          ? -(input.dividendDebitPerShareMicros * absEquityQty)
          : 0n;
      const realizedGrossDeltaMicros = -lot.totalCostMicros + dividendCashFlow;

      if (lot.strategyId !== null) {
        const strat = this.store.getStrategy(lot.strategyId);
        if (strat !== undefined) {
          this.updateStrategyOnLotSettlementInternal(strat, lot, absQty, realizedGrossDeltaMicros, input.occurredAtUtcMs);
        }
      }

      const rawAcc = this.store.getAccount(this.accountId);
      if (rawAcc !== undefined) {
        const reqs = this.recomputeMarginRequirementsInternal();
        this.store.upsertAccount({
          ...rawAcc,
          cashBalanceMicros:
            rawAcc.cashBalanceMicros + equityCashFlow + dividendCashFlow - eqFees.totalFeeMicros,
          initialMarginReqMicros: reqs.initialMarginReqMicros,
          maintenanceMarginReqMicros: reqs.maintenanceMarginReqMicros,
          updatedAtUtcMs: input.occurredAtUtcMs,
        });
      }
      return assigned.equityLot;
    });

    this.unpinOwner(`POS:${input.lotId}`);
    if (createdEquityLot !== null) {
      this.emitEvent({
        type: 'expiration_settlement',
        occurredAtUtcMs: input.occurredAtUtcMs,
        account: this.computeAccountSnapshotSync(input.occurredAtUtcMs),
      });
    }
    return createdEquityLot;
  }

  public expireOptionLotWorthless(input: ExpireOptionWorthlessInput): void {
    this.store.transaction(() => {
      const lot = this.store.getPositionLot(input.lotId);
      if (lot === undefined || lot.status !== 'OPEN' || lot.assetClass !== 'US_OPTION' || lot.signedQty === 0n) {
        return;
      }
      const absQty = lot.signedQty < 0n ? -lot.signedQty : lot.signedQty;
      const realizedGrossDeltaMicros = -lot.totalCostMicros;

      this.store.expirePositionLot({
        lotId: lot.lotId,
        status: 'EXPIRED',
        closedAtUtcMs: input.occurredAtUtcMs,
      });

      if (lot.strategyId !== null) {
        const strat = this.store.getStrategy(lot.strategyId);
        if (strat !== undefined) {
          this.updateStrategyOnLotSettlementInternal(strat, lot, absQty, realizedGrossDeltaMicros, input.occurredAtUtcMs);
        }
      }

      const rawAcc = this.store.getAccount(this.accountId);
      if (rawAcc !== undefined) {
        const reqs = this.recomputeMarginRequirementsInternal();
        this.store.upsertAccount({
          ...rawAcc,
          initialMarginReqMicros: reqs.initialMarginReqMicros,
          maintenanceMarginReqMicros: reqs.maintenanceMarginReqMicros,
          updatedAtUtcMs: input.occurredAtUtcMs,
        });
      }
    });

    this.unpinOwner(`POS:${input.lotId}`);
    this.emitEvent({
      type: 'expiration_settlement',
      occurredAtUtcMs: input.occurredAtUtcMs,
      account: this.computeAccountSnapshotSync(input.occurredAtUtcMs),
    });
  }

  private updateStrategyOnLotSettlementInternal(
    strat: StrategyRecordV2,
    _lot: PositionLotRecordV2,
    _closedUnits: bigint,
    realizedGrossDeltaMicros: Micros,
    occurredAtUtcMs: number,
  ): void {
    const remainingOpenLotsForStrat = this.store
      .listPositionLots({ venue: this.venue, assetClass: 'US_OPTION', status: 'OPEN' })
      .filter((l) => l.strategyId === strat.strategyId && l.signedQty !== 0n);

    const qtyBySym = new Map<string, bigint>();
    for (const l of remainingOpenLotsForStrat) {
      qtyBySym.set(l.symbol, (qtyBySym.get(l.symbol) ?? 0n) + l.signedQty);
    }

    let minIntactCombos = strat.legs.length > 0 ? strat.openQty : 0;
    for (const leg of strat.legs) {
      const net = qtyBySym.get(leg.symbol) ?? 0n;
      const aligned = leg.side === 'buy' ? net : -net;
      const combos = aligned > 0n ? Number(aligned / BigInt(leg.ratioQty)) : 0;
      if (combos < minIntactCombos) {
        minIntactCombos = combos;
      }
    }

    this.store.upsertStrategy({
      ...strat,
      openQty: minIntactCombos,
      realizedPnlMicros: strat.realizedPnlMicros + realizedGrossDeltaMicros,
      status: minIntactCombos === 0 ? 'CLOSED' : 'PARTIALLY_CLOSED',
      updatedAtUtcMs: occurredAtUtcMs,
    });
  }

  /**
   * Computes exact ledger reconciliation invariant in `Micros` (`bigint`):
   * `ΔCash + OptionMV + StockMV === RealizedPnL + UnrealizedPnL - TotalFees` -> `driftMicros === 0n`.
   */
  public computeAccountingLedgerReport(
    marks: {
      readonly optionMidBySymbol?: ReadonlyMap<string, Micros>;
      readonly stockSpotBySymbol?: ReadonlyMap<string, Micros>;
    } = {},
  ): LocalSimLedgerReport {
    const account = this.store.getAccount(this.accountId);
    if (account === undefined) {
      throw new Error('LOCAL_SIM_ACCOUNT_MISSING');
    }

    const openLots = this.store.listPositionLots({ venue: this.venue, status: 'OPEN' });
    let optionMarketValueMicros = 0n;
    let openOptionCostMicros = 0n;
    let stockMarketValueMicros = 0n;
    let openStockCostMicros = 0n;

    for (const lot of openLots) {
      if (lot.signedQty === 0n) continue;
      if (lot.assetClass === 'US_OPTION') {
        const mark =
          marks.optionMidBySymbol?.get(lot.symbol) ??
          this.resolveOptionMarkMicros(lot) ??
          0n;
        optionMarketValueMicros += lot.signedQty * BigInt(lot.multiplier) * mark;
        openOptionCostMicros += lot.totalCostMicros;
      } else {
        const spot =
          marks.stockSpotBySymbol?.get(lot.symbol) ??
          this.resolveEquityMarkMicros(lot) ??
          0n;
        stockMarketValueMicros += lot.signedQty * BigInt(lot.multiplier) * spot;
        openStockCostMicros += lot.totalCostMicros;
      }
    }

    const allStrategies = this.store.listStrategies(this.venue);
    const realizedPnlMicros = allStrategies.reduce((sum, s) => sum + s.realizedPnlMicros, 0n);

    const unrealizedPnlMicros =
      optionMarketValueMicros -
      openOptionCostMicros +
      (stockMarketValueMicros - openStockCostMicros);

    const fillFees = this.store.listFills(this.venue).reduce((sum, f) => sum + f.fees.totalFeeMicros, 0n);
    const assignmentFees = this.store
      .listPositionLots({ venue: this.venue, assetClass: 'US_EQUITY' })
      .reduce((sum, l) => sum + l.feesPaidMicros, 0n);
    const totalFeesMicros = fillFees + assignmentFees;

    const deltaCashMicros = account.cashBalanceMicros - this.config.initialCashMicros;
    const lhs = deltaCashMicros + optionMarketValueMicros + stockMarketValueMicros;
    const rhs = realizedPnlMicros + unrealizedPnlMicros - totalFeesMicros;
    const driftMicros = lhs - rhs;

    return {
      initialCashMicros: this.config.initialCashMicros,
      cashBalanceMicros: account.cashBalanceMicros,
      deltaCashMicros,
      optionMarketValueMicros,
      stockMarketValueMicros,
      realizedPnlMicros,
      unrealizedPnlMicros,
      totalFeesMicros,
      driftMicros,
    };
  }
}
