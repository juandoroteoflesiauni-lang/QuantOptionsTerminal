import type { BrokerVenue, NormalizedOrderLeg } from '../../core/execution/brokerContract.js';
import type { ExecStoreV2 } from './execStoreV2.js';
import { getEtDateTimeParts, type LocalSimBroker, type OptionSubscriptionPinningPort } from './sim/localSimBroker.js';

export type CorporateActionKind =
  | 'cash_dividend'
  | 'split'
  | 'reverse_split'
  | 'merger'
  | 'spinoff'
  | 'non_standard'
  | 'none';

export interface CorporateActionAuditResult {
  readonly nonStandard: boolean;
  readonly eventKind: CorporateActionKind;
  readonly reason?: string;
}

export interface SessionLifecycleDaemonDeps {
  readonly store: ExecStoreV2;
  readonly broker: LocalSimBroker;
  readonly venue?: BrokerVenue;
  readonly pinning?: OptionSubscriptionPinningPort;
  readonly nowMs?: () => number;
  readonly intervalMs?: number;
  readonly inspectCorporateActions?: (
    underlying: string,
    legs: readonly NormalizedOrderLeg[],
    tradeDateEt: string,
  ) => Promise<CorporateActionAuditResult> | CorporateActionAuditResult;
  readonly onRuleAutoDisabled?: (ruleId: string, strategyId: string, reason: string) => void;
}

export interface SessionLifecycleTickResult {
  readonly hydratedOrdersCount: number;
  readonly hydratedRulesCount: number;
  readonly expiredOrdersCount: number;
  readonly corporateCanceledOrderIds: readonly string[];
  readonly corporateDisabledRuleIds: readonly string[];
}

export const DEFAULT_SESSION_LIFECYCLE_INTERVAL_MS = 5_000;

/**
 * Manages GTC/GTD/Rule persistence across restarts (re-pinning `ORD:*` and `RULE:*`),
 * DAY 16:00 ET / GTD auto-expiration, and 09:30 ET GTC corporate-action integrity audits
 * (canceling splits/mergers/non-standard adjustments while keeping cash dividends live).
 */
export class SessionLifecycleDaemon {
  private readonly store: ExecStoreV2;
  private readonly broker: LocalSimBroker;
  private readonly venue: BrokerVenue;
  private readonly pinning: OptionSubscriptionPinningPort | undefined;
  private readonly nowMs: () => number;
  private readonly intervalMs: number;
  private readonly inspectCorporateActions: SessionLifecycleDaemonDeps['inspectCorporateActions'];
  private readonly onRuleAutoDisabled: SessionLifecycleDaemonDeps['onRuleAutoDisabled'];

  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<SessionLifecycleTickResult> | undefined;
  private hydrated = false;
  private lastAuditedTradeDateEt: string | null = null;

  public constructor(deps: SessionLifecycleDaemonDeps) {
    this.store = deps.store;
    this.broker = deps.broker;
    this.venue = deps.venue ?? 'LOCAL_SIM';
    this.pinning = deps.pinning;
    this.nowMs = deps.nowMs ?? Date.now;
    this.intervalMs = deps.intervalMs ?? DEFAULT_SESSION_LIFECYCLE_INTERVAL_MS;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs <= 0) {
      throw new RangeError('INVALID_SESSION_LIFECYCLE_INTERVAL');
    }
    this.inspectCorporateActions = deps.inspectCorporateActions;
    this.onRuleAutoDisabled = deps.onRuleAutoDisabled;
  }

  public hydrateOnStartup(): {
    readonly hydratedOrdersCount: number;
    readonly hydratedRulesCount: number;
  } {
    const openOrders = this.store.listOpenOrders(this.venue);
    const armedRules = this.store.listRulesV2({
      venue: this.venue,
      status: 'ARMED',
      enabledOnly: true,
    });

    if (this.pinning !== undefined) {
      for (const order of openOrders) {
        const syms = order.legs.map((l) => l.symbol);
        if (syms.length > 0) {
          this.pinning.pinOptionContracts(`ORD:${order.orderId}`, syms);
        }
      }
      for (const rule of armedRules) {
        const syms = rule.legs.map((l) => l.symbol);
        if (syms.length > 0) {
          this.pinning.pinOptionContracts(`RULE:${rule.ruleId}`, syms);
        }
      }
    }

    this.hydrated = true;
    return {
      hydratedOrdersCount: openOrders.length,
      hydratedRulesCount: armedRules.length,
    };
  }

  public start(): void {
    if (!this.hydrated) {
      this.hydrateOnStartup();
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  public async tick(nowUtcMs = this.nowMs()): Promise<SessionLifecycleTickResult> {
    if (this.inFlight !== undefined) {
      return await this.inFlight;
    }
    const task = this.runTick(nowUtcMs).finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = task;
    return await task;
  }

  private async runTick(evalNowMs: number): Promise<SessionLifecycleTickResult> {
    let hydratedOrdersCount = 0;
    let hydratedRulesCount = 0;
    if (!this.hydrated) {
      const h = this.hydrateOnStartup();
      hydratedOrdersCount = h.hydratedOrdersCount;
      hydratedRulesCount = h.hydratedRulesCount;
    }

    const expired = this.broker.reconcileTimeInForceExpirations(evalNowMs);

    const et = getEtDateTimeParts(evalNowMs);
    const corporateCanceledOrderIds: string[] = [];
    const corporateDisabledRuleIds: string[] = [];

    if (
      et.isWeekday &&
      et.minuteOfDay >= 9 * 60 + 30 &&
      this.lastAuditedTradeDateEt !== et.tradeDateEt
    ) {
      this.lastAuditedTradeDateEt = et.tradeDateEt;
      const corpAuditCache = new Map<string, CorporateActionAuditResult>();
      const auditContracts = async (
        underlying: string,
        legs: readonly NormalizedOrderLeg[],
      ): Promise<string | null> => {
        for (const leg of legs) {
          const desc = this.broker.describeContract(leg.symbol);
          if (
            !desc.isStandard ||
            desc.isBinary === true ||
            (desc.additionalUnderlyings !== undefined && desc.additionalUnderlyings.length > 0)
          ) {
            return `GTC_NON_STANDARD_CONTRACT:${leg.symbol}`;
          }
        }
        if (this.inspectCorporateActions === undefined) {
          return null;
        }
        const cacheKey = `${underlying.trim().toUpperCase()}::${legs
          .map((l) => `${l.symbol.trim().toUpperCase()}:${l.side}:${String(l.ratioQty)}`)
          .sort()
          .join('|')}`;
        let check = corpAuditCache.get(cacheKey);
        if (check === undefined) {
          check = await this.inspectCorporateActions(underlying, legs, et.tradeDateEt);
          corpAuditCache.set(cacheKey, check);
        }
        if (check.eventKind !== 'cash_dividend' && check.nonStandard) {
          return check.reason ?? `GTC_CORPORATE_ACTION_${check.eventKind.toUpperCase()}`;
        }
        return null;
      };

      const openOrders = this.store.listOpenOrders(this.venue);

      for (const order of openOrders) {
        if (order.timeInForce !== 'GTC' && order.timeInForce !== 'GTD') {
          continue;
        }
        const nonStandardReason = await auditContracts(order.underlying, order.legs);

        if (nonStandardReason !== null) {
          this.broker.cancelOrderWithReason(
            order.orderId,
            'NON_STANDARD_OR_BINARY_CONTRACT',
            nonStandardReason,
            evalNowMs,
          );
          corporateCanceledOrderIds.push(order.orderId);

          if (order.strategyId !== null) {
            const disabled = this.store.disableRulesForStrategyV2(
              this.venue,
              order.strategyId,
              'DISABLED',
              evalNowMs,
            );
            for (const ruleId of disabled) {
              this.store.recordRuleV2Notice(ruleId, nonStandardReason, evalNowMs);
              this.pinning?.unpinOptionContracts(`RULE:${ruleId}`);
              corporateDisabledRuleIds.push(ruleId);
              this.onRuleAutoDisabled?.(ruleId, order.strategyId, nonStandardReason);
            }
          }
        }
      }

      const armedRules = this.store.listRulesV2({
        venue: this.venue,
        status: 'ARMED',
      });
      for (const rule of armedRules) {
        const nonStandardReason = await auditContracts(rule.underlying, rule.legs);
        if (nonStandardReason === null) {
          continue;
        }
        this.store.upsertRuleV2({
          ruleId: rule.ruleId,
          venue: rule.venue,
          strategyId: rule.strategyId,
          ocaGroupId: rule.ocaGroupId,
          enabled: false,
          mode: rule.mode,
          autoExecConfirmedAtUtcMs: rule.autoExecConfirmedAtUtcMs,
          ruleKind: rule.ruleKind,
          triggerMode: rule.triggerMode,
          tpCloseDebitMicros: rule.tpCloseDebitMicros,
          slCloseDebitMicros: rule.slCloseDebitMicros,
          highWaterMarkMicros: rule.highWaterMarkMicros,
          activationProfitMicros: rule.activationProfitMicros,
          trailingArmed: rule.trailingArmed,
          trailingOffsetMicros: rule.trailingOffsetMicros,
          trailingPctBps: rule.trailingPctBps,
          structuralAnchor: rule.structuralAnchor,
          structuralDirection: rule.structuralDirection,
          structuralTimeframe: rule.structuralTimeframe,
          structuralLevelMicros: rule.structuralLevelMicros,
          debounceMs: rule.debounceMs,
          hysteresisBps: rule.hysteresisBps,
          walkerConfig: rule.walkerConfig,
          legs: rule.legs,
          underlying: rule.underlying,
          status: 'DISABLED',
          nowUtcMs: evalNowMs,
        });
        this.store.recordRuleV2Notice(rule.ruleId, nonStandardReason, evalNowMs);
        this.pinning?.unpinOptionContracts(`RULE:${rule.ruleId}`);
        corporateDisabledRuleIds.push(rule.ruleId);
        this.onRuleAutoDisabled?.(rule.ruleId, rule.strategyId, nonStandardReason);
      }
    }

    return {
      hydratedOrdersCount,
      hydratedRulesCount,
      expiredOrdersCount: expired.length,
      corporateCanceledOrderIds,
      corporateDisabledRuleIds,
    };
  }
}
