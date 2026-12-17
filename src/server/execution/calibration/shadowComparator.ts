import { randomUUID } from 'node:crypto';
import {
  computeShadowCalibrationReport,
  formatMicrosToDecimal,
  type CanonicalOrderState,
  type Micros,
  type NormalizedOrderIntent,
  type ShadowCalibrationReport,
  type ShadowCalibrationThresholds,
  type ShadowComparisonSample,
  type ShadowVenue,
} from '../../../core/execution/index.js';
import {
  ExecStoreV2,
  type ShadowComparisonRecordV2,
} from '../execStoreV2.js';
import type { LivePricingService } from '../livePricingService.js';
import { LocalSimBroker, type LocalSimConfig } from '../sim/localSimBroker.js';

export interface ShadowComparatorDependencies {
  /** Main persistent ExecStoreV2 storing `shadow_comparisons_v2`. */
  readonly store: ExecStoreV2;
  /** Shared real-time OPRA pricing service (identical ticks as the real IBKR order). */
  readonly pricing: LivePricingService;
  readonly nowMs?: () => number;
  readonly shadowSimConfig?: Partial<LocalSimConfig>;
  readonly getLegTradeCount60s?: (symbol: string) => number | undefined;
  readonly thresholds?: Partial<ShadowCalibrationThresholds>;
}

export interface SerializedShadowReportDto {
  readonly venue: ShadowVenue | 'ALL';
  readonly generatedAtUtcMs: number;
  readonly status: ShadowCalibrationReport['status'];
  readonly breachedMetrics: ShadowCalibrationReport['breachedMetrics'];
  readonly ordersTotal: number;
  readonly realFilledCount: number;
  readonly simFilledCount: number;
  readonly pairedSlippageCount: number;
  readonly pairedFeeCount: number;
  readonly pairedTtfCount: number;
  readonly fillRateReal: number | null;
  readonly fillRateSim: number | null;
  readonly fillRateErrorPp: number | null;
  readonly sumSlippageDiffMicros: string;
  readonly meanSlippageErrorTicks: number | null;
  readonly sumAbsFeeErrorMicros: string;
  readonly meanAbsFeeErrorMicros: string | null;
  readonly meanAbsFeeErrorUsd: number | null;
  readonly medianTtfErrorMs: number | null;
  readonly thresholds: ShadowCalibrationReport['thresholds'];
  readonly comparisons: readonly {
    readonly comparisonId: string;
    readonly venue: ShadowVenue;
    readonly realOrderId: string;
    readonly simOrderId: string | null;
    readonly underlying: string;
    readonly qty: number;
    readonly limitNetDebitUsd: string;
    readonly submittedAtUtcMs: number;
    readonly realState: CanonicalOrderState;
    readonly simState: CanonicalOrderState;
    readonly realFilledQty: number;
    readonly simFilledQty: number;
    readonly realAvgFillNetDebitUsd: string | null;
    readonly simAvgFillNetDebitUsd: string | null;
    readonly realTotalFeeUsd: string | null;
    readonly simTotalFeeUsd: string | null;
    readonly realTtfMs: number | null;
    readonly simTtfMs: number | null;
  }[];
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

const SHADOW_ISOLATED_CASH_MICROS: Micros = 1_000_000_000_000n; // $1,000,000 isolated shadow capacity

/**
 * Passive parallel calibration engine (`ShadowComparator`).
 *
 * Mirrors orders placed on `IBKR_PAPER` (Stage A) or `IBKR_LIVE` (Stage B) into an
 * isolated in-memory `LocalSimBroker` backed by `ExecStoreV2(':memory:')`, sharing
 * the EXACT same `LivePricingService` real-time OPRA ticks:
 * - Never sends duplicate orders to IBKR.
 * - Never mutates the user's primary `LOCAL_SIM` portfolio/ledger.
 * - Runs strictly non-blocking (`try/catch` isolated) so shadow faults can never
 *   disrupt live/paper IBKR order routing.
 */
export class ShadowComparator {
  private readonly store: ExecStoreV2;
  private readonly shadowStore: ExecStoreV2;
  private readonly shadowSim: LocalSimBroker;
  private readonly nowMs: () => number;
  private readonly thresholds: Partial<ShadowCalibrationThresholds> | undefined;
  private readonly realToSimOrderId = new Map<string, string>();
  private readonly simToRealOrderId = new Map<string, string>();
  private readonly submittedAtByRealOrderId = new Map<string, number>();
  private readonly unsubShadowEvents: () => void;
  private closed = false;

  public constructor(deps: ShadowComparatorDependencies) {
    this.store = deps.store;
    this.nowMs = deps.nowMs ?? Date.now;
    this.thresholds = deps.thresholds;
    this.shadowStore = new ExecStoreV2(':memory:');
    this.shadowSim = new LocalSimBroker({
      store: this.shadowStore,
      pricing: deps.pricing,
      nowMs: this.nowMs,
      ...(deps.getLegTradeCount60s === undefined ? {} : { getLegTradeCount60s: deps.getLegTradeCount60s }),
      config: {
        initialCashMicros: SHADOW_ISOLATED_CASH_MICROS,
        latencyMs: 250,
        allowOpeningWindowForTest: true,
        autoEvaluateOnSubmit: false,
        simulateIbkrAutoLiquidation: false,
        ...deps.shadowSimConfig,
      },
    });

    this.unsubShadowEvents = this.shadowSim.subscribeEvents(event => {
      try {
        const simOrderId = event.order?.orderId ?? event.fill?.orderId ?? event.orderId;
        if (simOrderId === undefined) return;
        const realOrderId = this.simToRealOrderId.get(simOrderId);
        if (realOrderId === undefined) return;
        const simOrder = this.shadowStore.getOrder(simOrderId);
        if (simOrder === undefined) return;
        const submittedAt = this.submittedAtByRealOrderId.get(realOrderId) ?? simOrder.submittedAtUtcMs;
        const existing = this.store.getShadowComparisonByRealOrderId(realOrderId);
        const simFilled = simOrder.filledQty > 0;
        const simTtfMs =
          simFilled && existing?.simTtfMs === null
            ? Math.max(0, event.occurredAtUtcMs - submittedAt)
            : existing?.simTtfMs ?? null;

        this.store.updateShadowSimOutcome(realOrderId, {
          simOrderId: simOrder.orderId,
          simState: simOrder.state,
          simFilledQty: simOrder.filledQty,
          simAvgFillNetDebitMicros: simOrder.avgFillNetDebitMicros,
          simTotalFeeMicros: simFilled ? simOrder.totalFeeMicros : null,
          simTtfMs,
          updatedAtUtcMs: event.occurredAtUtcMs,
        });
      } catch {
        // Passive shadow telemetry must never propagate errors into execution hot paths.
      }
    });
  }

  public get isolatedShadowBroker(): LocalSimBroker {
    return this.shadowSim;
  }

  public async mirrorSubmittedOrder(
    realIntent: NormalizedOrderIntent,
    initialRealState: CanonicalOrderState = 'WORKING',
  ): Promise<ShadowComparisonRecordV2 | null> {
    if (realIntent.venue !== 'IBKR_PAPER' && realIntent.venue !== 'IBKR_LIVE') {
      return null;
    }
    try {
      const comparisonId = `shcmp-${randomUUID().slice(0, 12)}`;
      const simOrderId = `shd-${realIntent.orderId}`;
      const submittedAt = realIntent.submittedAtUtcMs;
      this.submittedAtByRealOrderId.set(realIntent.orderId, submittedAt);

      const savedComparison = this.store.upsertShadowComparison({
        comparisonId,
        venue: realIntent.venue,
        realOrderId: realIntent.orderId,
        simOrderId,
        strategyId: realIntent.strategyId ?? null,
        underlying: realIntent.underlying,
        legs: realIntent.legs,
        qty: realIntent.qty,
        limitNetDebitMicros: realIntent.limitNetDebitMicros,
        submittedAtUtcMs: submittedAt,
        realState: initialRealState,
        simState: 'PENDING_NEW',
        updatedAtUtcMs: this.nowMs(),
      });

      this.realToSimOrderId.set(realIntent.orderId, simOrderId);
      this.simToRealOrderId.set(simOrderId, realIntent.orderId);

      // Submit into isolated in-memory shadow simulator (same legs, qty, limit, TIF, routing)
      // Always use OPEN on isolated shadow store if no matching shadow strategy exists, so
      // passive microstructure/fee simulation still runs on real CLOSE orders.
      // For multi-expiry ROLL without a matching shadow strategy, skip shadow sim submission gracefully.
      const shadowStrat =
        realIntent.strategyId === undefined
          ? undefined
          : this.shadowStore.getStrategy(realIntent.strategyId);
      if (realIntent.action === 'ROLL' && (shadowStrat === undefined || shadowStrat.openQty < realIntent.qty)) {
        return savedComparison;
      }
      const shadowAction =
        realIntent.action !== 'OPEN' && shadowStrat !== undefined
          ? realIntent.action
          : 'OPEN';

      const simResult = await this.shadowSim.submitOrder({
        ...realIntent,
        orderId: simOrderId,
        clientOrderId: `shd-${realIntent.clientOrderId}`,
        venue: 'LOCAL_SIM',
        action: shadowAction,
      });

      const simOrder = this.shadowStore.getOrder(simOrderId);
      const simFilled = simResult.filledQty > 0;
      const simTtfMs = simFilled ? Math.max(0, simResult.updatedAtUtcMs - submittedAt) : null;

      return (
        this.store.updateShadowSimOutcome(realIntent.orderId, {
          simOrderId,
          simState: simResult.state,
          simFilledQty: simResult.filledQty,
          simAvgFillNetDebitMicros: simResult.avgFillNetDebitMicros,
          simTotalFeeMicros: simFilled && simOrder !== undefined ? simOrder.totalFeeMicros : null,
          simTtfMs,
          updatedAtUtcMs: this.nowMs(),
        }) ?? null
      );
    } catch {
      return null;
    }
  }

  public async mirrorReplacedOrder(
    realOrderId: string,
    patch: { readonly limitNetDebitMicros?: Micros; readonly qty?: number },
  ): Promise<void> {
    try {
      const now = this.nowMs();
      this.store.updateShadowRealOutcome(realOrderId, {
        ...(patch.limitNetDebitMicros === undefined ? {} : { limitNetDebitMicros: patch.limitNetDebitMicros }),
        ...(patch.qty === undefined ? {} : { qty: patch.qty }),
        updatedAtUtcMs: now,
      });
      const simOrderId = this.realToSimOrderId.get(realOrderId);
      if (simOrderId === undefined) return;
      await this.shadowSim.replaceOrder(simOrderId, patch);
    } catch {
      // Passive shadow replace errors are isolated.
    }
  }

  public async mirrorCanceledOrder(realOrderId: string): Promise<void> {
    try {
      const now = this.nowMs();
      this.store.updateShadowRealOutcome(realOrderId, {
        realState: 'CANCELED',
        updatedAtUtcMs: now,
      });
      const simOrderId = this.realToSimOrderId.get(realOrderId);
      if (simOrderId === undefined) return;
      const simStatus = await this.shadowSim.cancelOrder(simOrderId);
      this.store.updateShadowSimOutcome(realOrderId, {
        simState: simStatus.state,
        updatedAtUtcMs: now,
      });
    } catch {
      // Passive shadow cancel errors are isolated.
    }
  }

  public recordRealOrderUpdate(input: {
    readonly realOrderId: string;
    readonly state: CanonicalOrderState;
    readonly filledQty: number;
    readonly avgFillNetDebitMicros: Micros | null;
    readonly totalFeeMicros?: Micros | null;
    readonly occurredAtUtcMs?: number;
  }): void {
    try {
      const existing = this.store.getShadowComparisonByRealOrderId(input.realOrderId);
      if (existing === undefined) return;
      const now = input.occurredAtUtcMs ?? this.nowMs();
      const submittedAt = this.submittedAtByRealOrderId.get(input.realOrderId) ?? existing.submittedAtUtcMs;
      const realFilled = input.filledQty > 0;
      const realTtfMs =
        realFilled && existing.realTtfMs === null
          ? Math.max(0, now - submittedAt)
          : existing.realTtfMs;

      this.store.updateShadowRealOutcome(input.realOrderId, {
        realState: input.state,
        realFilledQty: input.filledQty,
        realAvgFillNetDebitMicros: input.avgFillNetDebitMicros,
        ...(input.totalFeeMicros !== undefined ? { realTotalFeeMicros: input.totalFeeMicros } : {}),
        realTtfMs,
        updatedAtUtcMs: now,
      });

      if (
        input.filledQty === 0 &&
        (input.state === 'CANCELED' || input.state === 'EXPIRED' || input.state === 'REJECTED')
      ) {
        const simOrderId = this.realToSimOrderId.get(input.realOrderId) ?? existing.simOrderId ?? undefined;
        if (simOrderId !== undefined) {
          const simOrder = this.shadowStore.getOrder(simOrderId);
          if (
            simOrder !== undefined &&
            simOrder.state !== 'FILLED' &&
            simOrder.state !== 'CANCELED' &&
            simOrder.state !== 'EXPIRED' &&
            simOrder.state !== 'REJECTED'
          ) {
            void this.shadowSim
              .cancelOrder(simOrderId)
              .then(simStatus => {
                this.store.updateShadowSimOutcome(input.realOrderId, {
                  simState: simStatus.state,
                  updatedAtUtcMs: this.nowMs(),
                });
              })
              .catch(() => {
                // Passive shadow cancel errors are isolated.
              });
          }
        }
      }
    } catch {
      // Passive shadow update errors are isolated.
    }
  }

  public recordRealCommission(realOrderId: string, orderTotalFeeMicros: Micros, occurredAtUtcMs?: number): void {
    try {
      this.store.updateShadowRealOutcome(realOrderId, {
        realTotalFeeMicros: orderTotalFeeMicros,
        updatedAtUtcMs: occurredAtUtcMs ?? this.nowMs(),
      });
    } catch {
      // Passive shadow commission errors are isolated.
    }
  }

  public async evaluateShadowWorkingOrders(nowUtcMs?: number): Promise<void> {
    try {
      if (this.shadowStore.listOpenOrders('LOCAL_SIM').length === 0) return;
      await this.shadowSim.evaluateWorkingOrders(nowUtcMs ?? this.nowMs());
    } catch {
      // Passive shadow evaluation errors are isolated.
    }
  }

  public computeReport(venueFilter: ShadowVenue | 'ALL' = 'ALL'): ShadowCalibrationReport {
    const records = this.store.listShadowComparisons(venueFilter);
    const samples: ShadowComparisonSample[] = records.map(r => ({
      comparisonId: r.comparisonId,
      venue: r.venue,
      realState: r.realState,
      simState: r.simState,
      realFilledQty: r.realFilledQty,
      simFilledQty: r.simFilledQty,
      realAvgFillNetDebitMicros: r.realAvgFillNetDebitMicros,
      simAvgFillNetDebitMicros: r.simAvgFillNetDebitMicros,
      realTotalFeeMicros: r.realTotalFeeMicros,
      simTotalFeeMicros: r.simTotalFeeMicros,
      realTtfMs: r.realTtfMs,
      simTtfMs: r.simTtfMs,
    }));
    return computeShadowCalibrationReport(samples, {
      venueFilter,
      ...(this.thresholds === undefined ? {} : { thresholds: this.thresholds }),
    });
  }

  public getSerializedReport(venueFilter: ShadowVenue | 'ALL' = 'ALL'): SerializedShadowReportDto {
    const records = this.store.listShadowComparisons(venueFilter);
    const report = this.computeReport(venueFilter);
    return {
      venue: venueFilter,
      generatedAtUtcMs: this.nowMs(),
      status: report.status,
      breachedMetrics: report.breachedMetrics,
      ordersTotal: report.ordersTotal,
      realFilledCount: report.realFilledCount,
      simFilledCount: report.simFilledCount,
      pairedSlippageCount: report.pairedSlippageCount,
      pairedFeeCount: report.pairedFeeCount,
      pairedTtfCount: report.pairedTtfCount,
      fillRateReal: finiteOrNull(report.fillRateReal),
      fillRateSim: finiteOrNull(report.fillRateSim),
      fillRateErrorPp: finiteOrNull(report.fillRateErrorPp),
      sumSlippageDiffMicros: report.sumSlippageDiffMicros.toString(),
      meanSlippageErrorTicks: finiteOrNull(report.meanSlippageErrorTicks),
      sumAbsFeeErrorMicros: report.sumAbsFeeErrorMicros.toString(),
      meanAbsFeeErrorMicros:
        report.meanAbsFeeErrorMicros === null ? null : report.meanAbsFeeErrorMicros.toString(),
      meanAbsFeeErrorUsd: finiteOrNull(report.meanAbsFeeErrorUsd),
      medianTtfErrorMs: finiteOrNull(report.medianTtfErrorMs),
      thresholds: report.thresholds,
      comparisons: records.map(r => ({
        comparisonId: r.comparisonId,
        venue: r.venue,
        realOrderId: r.realOrderId,
        simOrderId: r.simOrderId,
        underlying: r.underlying,
        qty: r.qty,
        limitNetDebitUsd: formatMicrosToDecimal(r.limitNetDebitMicros),
        submittedAtUtcMs: r.submittedAtUtcMs,
        realState: r.realState,
        simState: r.simState,
        realFilledQty: r.realFilledQty,
        simFilledQty: r.simFilledQty,
        realAvgFillNetDebitUsd:
          r.realAvgFillNetDebitMicros === null ? null : formatMicrosToDecimal(r.realAvgFillNetDebitMicros),
        simAvgFillNetDebitUsd:
          r.simAvgFillNetDebitMicros === null ? null : formatMicrosToDecimal(r.simAvgFillNetDebitMicros),
        realTotalFeeUsd: r.realTotalFeeMicros === null ? null : formatMicrosToDecimal(r.realTotalFeeMicros),
        simTotalFeeUsd: r.simTotalFeeMicros === null ? null : formatMicrosToDecimal(r.simTotalFeeMicros),
        realTtfMs: r.realTtfMs,
        simTtfMs: r.simTtfMs,
      })),
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubShadowEvents();
    this.shadowStore.close();
  }
}
