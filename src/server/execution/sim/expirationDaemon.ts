import type { Micros, NormalizedOrderLeg, SettlementTime } from '../../../core/execution/brokerContract.js';
import { projectComboNetDebitToLegFills } from '../../../core/execution/cobMatching.js';
import { formatMicrosToDecimal, parseDecimalToMicros } from '../../../core/execution/decimalMicros.js';
import { evaluateEarlyAssignmentExDivRisk } from '../../../core/execution/earlyAssignment.js';
import { formatOccSymbol, parseOccSymbol } from '../../../core/execution/occ.js';
import type { ExecStoreV2, PositionLotRecordV2 } from '../execStoreV2.js';
import type { LivePricingLegSpec, LivePricingService } from '../livePricingService.js';
import {
  DEFAULT_EQUITY_INITIAL_MARGIN_BPS,
  getEtDateTimeParts,
  type LocalSimBroker,
} from './localSimBroker.js';

export const DEFAULT_OCC_ITM_THRESHOLD_MICROS: Micros = 10_000n;
export const DEFAULT_PIN_RISK_THRESHOLD_BPS = 9_000;
export const DEFAULT_EX_DIV_ALERT_START_MINUTE_ET = 15 * 60;
export const DEFAULT_EX_DIV_CLOSE_ASSIGN_MINUTE_ET = 15 * 60 + 55;

export interface ExDivCalendarEntry {
  readonly exDivDate: string;
  readonly dividendMicros: Micros;
  readonly dividendAmount: number;
  readonly riskFreeRate: number;
  readonly volatility: number;
  readonly dividendYield?: number;
  readonly spotMicros?: Micros;
  readonly putAskByStrikeMicros?: Readonly<Record<string, number>>;
  readonly putMidByStrikeMicros?: Readonly<Record<string, number>>;
}

export type RiskAlertKind =
  | 'PIN_RISK_CRITICAL'
  | 'EARLY_ASSIGNMENT_WARN'
  | 'EARLY_ASSIGNMENT_CRITICAL'
  | 'INTRADAY_MARGIN_DEFICIT';

export interface ExpirationRiskAlert {
  readonly alertId: string;
  readonly kind: RiskAlertKind;
  readonly severity: 'WARN' | 'CRITICAL';
  readonly underlying: string;
  readonly symbol?: string;
  readonly strategyId?: string;
  readonly message: string;
  readonly occurredAtUtcMs: number;
  readonly autoLiquidated?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ExpirationDaemonConfig {
  readonly intervalMs: number;
  readonly simulateIbkrAutoLiquidation: boolean;
  readonly equityInitialMarginRateBps: number;
  readonly pinRiskThresholdBps: number;
  readonly occItmThresholdMicros: Micros;
  readonly exDivAlertStartMinuteEt: number;
  readonly exDivCloseAssignMinuteEt: number;
}

export interface ExpirationDaemonTickResult {
  readonly evaluatedAtUtcMs: number;
  readonly tradeDateEt: string;
  readonly newAlerts: readonly ExpirationRiskAlert[];
  readonly autoLiquidatedStrategyIds: readonly string[];
  readonly settledLotIds: readonly string[];
  readonly earlyAssignedLotIds: readonly string[];
}

export interface ExpirationDaemonDependencies {
  readonly broker: LocalSimBroker;
  readonly store: ExecStoreV2;
  readonly pricing: LivePricingService;
  readonly nowMs?: () => number;
  readonly intervalMs?: number;
  readonly simulateIbkrAutoLiquidation?: boolean;
  readonly equityInitialMarginRateBps?: number;
  readonly pinRiskThresholdBps?: number;
  readonly occItmThresholdMicros?: Micros;
  readonly exDivAlertStartMinuteEt?: number;
  readonly exDivCloseAssignMinuteEt?: number;
  readonly getSpotPriceMicros?: (underlying: string, nowUtcMs: number) => Micros | null | undefined;
  readonly getSettlementSpotMicros?: (
    underlying: string,
    expiration: string,
    settlementTime: SettlementTime,
    nowUtcMs: number,
  ) => Micros | null | undefined;
  readonly getExDivCalendar?: (
    underlying: string,
    tradeDateEt: string,
    nowUtcMs: number,
  ) => ExDivCalendarEntry | null | undefined;
}

function daysBetweenDates(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

function computeProjectedDeliveryMarginMicros(
  lots: readonly PositionLotRecordV2[],
  scenarioSpotMicros: Micros,
  occItmThresholdMicros: Micros,
  equityInitialMarginRateBps: number,
): { readonly netShares: bigint; readonly marginReqMicros: Micros } {
  let netShares = 0n;
  let longSharesTotal = 0n;
  let longNotionalTotal = 0n;
  let shortSharesTotal = 0n;
  let shortNotionalTotal = 0n;

  for (const lot of lots) {
    if (lot.signedQty === 0n || lot.strikeMicros === undefined) continue;
    const strike = lot.strikeMicros;
    const intrinsic =
      lot.optionType === 'C'
        ? scenarioSpotMicros > strike
          ? scenarioSpotMicros - strike
          : 0n
        : strike > scenarioSpotMicros
          ? strike - scenarioSpotMicros
          : 0n;
    if (intrinsic < occItmThresholdMicros) continue;

    const callPutSign = lot.optionType === 'P' ? -1n : 1n;
    const lotShares = callPutSign * lot.signedQty * BigInt(lot.multiplier);
    netShares += lotShares;
    if (lotShares > 0n) {
      longSharesTotal += lotShares;
      longNotionalTotal += lotShares * strike;
    } else if (lotShares < 0n) {
      const absS = -lotShares;
      shortSharesTotal += absS;
      shortNotionalTotal += absS * strike;
    }
  }

  if (netShares === 0n) {
    return { netShares: 0n, marginReqMicros: 0n };
  }

  const absNetShares = netShares < 0n ? -netShares : netShares;
  const residualStrikeWeightedNotional =
    netShares > 0n
      ? longSharesTotal > 0n
        ? (absNetShares * longNotionalTotal) / longSharesTotal
        : 0n
      : shortSharesTotal > 0n
        ? (absNetShares * shortNotionalTotal) / shortSharesTotal
        : 0n;

  const marginReqMicros =
    (residualStrikeWeightedNotional * BigInt(equityInitialMarginRateBps)) / 10_000n;
  return { netShares, marginReqMicros };
}

/**
 * Execution v2 lifecycle risk daemon handling:
 *  - Pin Risk detection (`14:00-15:45 ET`, `DTE == 0` physical) across `[S, 0.99S, 1.01S]`
 *    and IBKR-style auto-liquidation (`P_nat + $0.01`).
 *  - `T-1` Ex-Dividend evaluation (`>= 15:00 ET`) and closing early assignment (`-D * M * Q`).
 *  - OCC expiration settlement (`>= $0.01` ITM; `AM` SOQ / `PM` official close; `CASH` vs `PHYSICAL`).
 */
export class ExpirationRiskDaemon {
  private readonly broker: LocalSimBroker;
  private readonly store: ExecStoreV2;
  private readonly pricing: LivePricingService;
  private readonly nowMs: () => number;
  private readonly getSpotPriceMicrosHook:
    | ((underlying: string, nowUtcMs: number) => Micros | null | undefined)
    | undefined;
  private readonly getSettlementSpotMicrosHook:
    | ((
        underlying: string,
        expiration: string,
        settlementTime: SettlementTime,
        nowUtcMs: number,
      ) => Micros | null | undefined)
    | undefined;
  private readonly getExDivCalendarHook:
    | ((underlying: string, tradeDateEt: string, nowUtcMs: number) => ExDivCalendarEntry | null | undefined)
    | undefined;

  private config: ExpirationDaemonConfig;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<ExpirationDaemonTickResult> | null = null;
  private readonly alerts: ExpirationRiskAlert[] = [];
  private readonly alertDedupe = new Set<string>();
  private readonly alertListeners = new Set<(alert: ExpirationRiskAlert) => void>();
  private alertSeq = 0;

  public constructor(deps: ExpirationDaemonDependencies) {
    this.broker = deps.broker;
    this.store = deps.store;
    this.pricing = deps.pricing;
    this.nowMs = deps.nowMs ?? Date.now;
    this.getSpotPriceMicrosHook = deps.getSpotPriceMicros;
    this.getSettlementSpotMicrosHook = deps.getSettlementSpotMicros;
    this.getExDivCalendarHook = deps.getExDivCalendar;
    this.config = {
      intervalMs: deps.intervalMs ?? 60_000,
      simulateIbkrAutoLiquidation:
        deps.simulateIbkrAutoLiquidation ?? deps.broker.getConfig().simulateIbkrAutoLiquidation,
      equityInitialMarginRateBps:
        deps.equityInitialMarginRateBps ?? DEFAULT_EQUITY_INITIAL_MARGIN_BPS,
      pinRiskThresholdBps: deps.pinRiskThresholdBps ?? DEFAULT_PIN_RISK_THRESHOLD_BPS,
      occItmThresholdMicros: deps.occItmThresholdMicros ?? DEFAULT_OCC_ITM_THRESHOLD_MICROS,
      exDivAlertStartMinuteEt: deps.exDivAlertStartMinuteEt ?? DEFAULT_EX_DIV_ALERT_START_MINUTE_ET,
      exDivCloseAssignMinuteEt: deps.exDivCloseAssignMinuteEt ?? DEFAULT_EX_DIV_CLOSE_ASSIGN_MINUTE_ET,
    };
  }

  public getConfig(): ExpirationDaemonConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<ExpirationDaemonConfig>): ExpirationDaemonConfig {
    this.config = { ...this.config, ...patch };
    return this.getConfig();
  }

  public start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public getAlerts(): readonly ExpirationRiskAlert[] {
    return [...this.alerts];
  }

  public clearAlerts(): void {
    this.alerts.length = 0;
    this.alertDedupe.clear();
  }

  public subscribeAlerts(listener: (alert: ExpirationRiskAlert) => void): () => void {
    this.alertListeners.add(listener);
    return () => {
      this.alertListeners.delete(listener);
    };
  }

  private pushAlert(
    dedupeKey: string,
    payload: Omit<ExpirationRiskAlert, 'alertId'>,
  ): ExpirationRiskAlert | null {
    if (this.alertDedupe.has(dedupeKey)) {
      return null;
    }
    this.alertDedupe.add(dedupeKey);
    this.alertSeq += 1;
    const alert: ExpirationRiskAlert = {
      ...payload,
      alertId: `alert-${String(this.alertSeq)}`,
    };
    this.alerts.push(alert);
    for (const listener of this.alertListeners) {
      try {
        listener(alert);
      } catch {
        this.alertListeners.delete(listener);
      }
    }
    return alert;
  }

  private resolveSpotMicros(underlying: string, nowUtcMs: number): Micros | null {
    const hookVal = this.getSpotPriceMicrosHook?.(underlying, nowUtcMs);
    if (hookVal !== undefined && hookVal !== null && hookVal > 0n) {
      return hookVal;
    }
    const obs = this.pricing.getLiveUnderlyingQuote(underlying);
    if (obs !== undefined && obs.price !== null && Number.isFinite(obs.price) && obs.price > 0) {
      return parseDecimalToMicros(obs.price.toFixed(6));
    }
    return null;
  }

  public tick(nowUtcMs?: number): Promise<ExpirationDaemonTickResult> {
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    const targetMs = nowUtcMs ?? this.nowMs();
    const task = this.runTick(targetMs).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  private async runTick(evalNowMs: number): Promise<ExpirationDaemonTickResult> {
    const et = getEtDateTimeParts(evalNowMs);
    const newAlerts: ExpirationRiskAlert[] = [];
    const autoLiquidatedStrategyIds: string[] = [];
    const settledLotIds: string[] = [];
    const earlyAssignedLotIds: string[] = [];

    // 1. Pin Risk Window (14:00 - 15:44:59 ET on trading days, DTE == 0 PHYSICAL)
    if (et.isWeekday && et.minuteOfDay >= 14 * 60 && et.minuteOfDay < 15 * 60 + 45) {
      const dte0PhysicalLots = this.store
        .listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_OPTION', status: 'OPEN' })
        .filter((lot) => {
          if (lot.signedQty === 0n || lot.expiration !== et.tradeDateEt) return false;
          const desc = this.broker.describeContract(lot.symbol);
          return desc.settlementType === 'PHYSICAL';
        });

      const lotsByUnderlying = new Map<string, PositionLotRecordV2[]>();
      for (const lot of dte0PhysicalLots) {
        const list = lotsByUnderlying.get(lot.underlying);
        if (list !== undefined) list.push(lot);
        else lotsByUnderlying.set(lot.underlying, [lot]);
      }

      for (const [underlying, lots] of lotsByUnderlying.entries()) {
        const spotMicros = this.resolveSpotMicros(underlying, evalNowMs);
        if (spotMicros === null || spotMicros <= 0n) continue;

        const scenarios: readonly Micros[] = [
          spotMicros,
          (spotMicros * 99n) / 100n,
          (spotMicros * 101n) / 100n,
        ];
        let worstMarginMicros = 0n;
        let worstNetShares = 0n;
        for (const scenSpot of scenarios) {
          const evalScen = computeProjectedDeliveryMarginMicros(
            lots,
            scenSpot,
            this.config.occItmThresholdMicros,
            this.config.equityInitialMarginRateBps,
          );
          if (evalScen.marginReqMicros >= worstMarginMicros) {
            worstMarginMicros = evalScen.marginReqMicros;
            worstNetShares = evalScen.netShares;
          }
        }

        const acct = await this.broker.getAccount();
        const breachesPinThreshold =
          worstMarginMicros > 0n &&
          (acct.availableFundsMicros <= 0n ||
            worstMarginMicros * 10_000n >
              acct.availableFundsMicros * BigInt(this.config.pinRiskThresholdBps));

        if (!breachesPinThreshold) continue;

        const autoLiqEnabled =
          this.config.simulateIbkrAutoLiquidation &&
          this.broker.getConfig().simulateIbkrAutoLiquidation;

        let didAutoLiq = false;
        if (autoLiqEnabled) {
          const stratIds = [...new Set(lots.map((l) => l.strategyId).filter((s): s is string => s !== null))];
          for (const strategyId of stratIds) {
            const strat = this.store.getStrategy(strategyId);
            if (strat === undefined || strat.openQty <= 0) continue;
            const stratDte0Lots = lots.filter((l) => l.strategyId === strategyId);
            if (stratDte0Lots.length === 0) continue;

            const closeLegs: NormalizedOrderLeg[] = strat.legs.map((leg) => {
              const closeSide = leg.side === 'buy' ? 'sell' : 'buy';
              return {
                symbol: leg.symbol,
                side: closeSide,
                ratioQty: leg.ratioQty,
                assetClass: 'US_OPTION',
                positionIntent: closeSide === 'buy' ? 'buy_to_close' : 'sell_to_close',
              };
            });
            const priceSpecs: LivePricingLegSpec[] = closeLegs.map((l) => ({
              symbol: l.symbol,
              side: l.side,
              ratioQty: l.ratioQty,
              minTickMicros: this.broker.describeContract(l.symbol).minTickMicros,
            }));
            const priced = await this.pricing.priceCombo(underlying, priceSpecs, {
              nowWallMs: evalNowMs,
              maxQuoteAgeMs: this.broker.getConfig().maxQuoteAgeMs,
            });
            if (!priced.nbbo.ok) continue;

            const liqDebitMicros = priced.nbbo.pNatMicros + 10_000n;
            const projected = projectComboNetDebitToLegFills(
              priced.nbbo.legs,
              liqDebitMicros,
            );
            if (projected === null) continue;

            this.broker.executeSystemCloseOrder({
              strategyId,
              legs: closeLegs,
              qty: strat.openQty,
              fillNetDebitMicros: liqDebitMicros,
              legFills: projected,
              occurredAtUtcMs: evalNowMs,
            });
            autoLiquidatedStrategyIds.push(strategyId);
            didAutoLiq = true;
          }
        }

        const alert = this.pushAlert(`PIN_RISK:${underlying}:${et.tradeDateEt}`, {
          kind: 'PIN_RISK_CRITICAL',
          severity: 'CRITICAL',
          underlying,
          message: `Pin Risk critical on ${underlying} DTE=0 physical expiry (projected delivery margin $${formatMicrosToDecimal(worstMarginMicros)} vs AvailableFunds $${formatMicrosToDecimal(acct.availableFundsMicros)})`,
          occurredAtUtcMs: evalNowMs,
          autoLiquidated: didAutoLiq,
          details: {
            worstMarginUsd: formatMicrosToDecimal(worstMarginMicros),
            worstNetShares: worstNetShares.toString(),
            availableFundsUsd: formatMicrosToDecimal(acct.availableFundsMicros),
          },
        });
        if (alert !== null) newAlerts.push(alert);
      }
    }

    // 2. Ex-Dividend T-1 Detection (>= 15:00 ET) & Close Early Assignment
    if (et.isWeekday && et.minuteOfDay >= this.config.exDivAlertStartMinuteEt) {
      const shortAmericanCalls = this.store
        .listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_OPTION', status: 'OPEN' })
        .filter(
          (lot) =>
            lot.signedQty < 0n &&
            lot.optionType === 'C' &&
            lot.exerciseStyle === 'AMERICAN' &&
            lot.expiration !== undefined &&
            lot.expiration > et.tradeDateEt,
        );

      for (const lot of shortAmericanCalls) {
        const calendarEntry = this.getExDivCalendarHook?.(lot.underlying, et.tradeDateEt, evalNowMs);
        if (calendarEntry == null || lot.expiration === undefined || lot.expiration < calendarEntry.exDivDate) {
          continue;
        }
        const spotMicros = calendarEntry.spotMicros ?? this.resolveSpotMicros(lot.underlying, evalNowMs);
        const strikeMicros = lot.strikeMicros ?? this.broker.describeContract(lot.symbol).strikeMicros;
        if (spotMicros === null || spotMicros <= 0n || strikeMicros === undefined || strikeMicros <= 0n) {
          continue;
        }

        const strikeKey = formatMicrosToDecimal(strikeMicros);
        const strikeMicrosKey = strikeMicros.toString();
        let putAsk: number | null =
          calendarEntry.putAskByStrikeMicros?.[strikeKey] ??
          calendarEntry.putAskByStrikeMicros?.[strikeMicrosKey] ??
          null;
        let putMidOrModel: number | null =
          calendarEntry.putMidByStrikeMicros?.[strikeKey] ??
          calendarEntry.putMidByStrikeMicros?.[strikeMicrosKey] ??
          null;

        if (putAsk === null && putMidOrModel === null) {
          const parsedCall = parseOccSymbol(lot.symbol);
          if (parsedCall !== null) {
            const putOcc = formatOccSymbol({
              underlying: parsedCall.underlying,
              expiration: parsedCall.expiration,
              optionType: 'P',
              strikeMicros: parsedCall.strikeMicros,
            });
            const putSnap =
              putOcc === null ? undefined : this.pricing.getLiveOptionQuoteSnapshot(putOcc.compactSymbol);
            if (putSnap !== undefined && putSnap.ask !== null && Number.isFinite(putSnap.ask)) {
              putAsk = putSnap.ask;
            }
            if (putSnap !== undefined && putSnap.mid !== null && Number.isFinite(putSnap.mid)) {
              putMidOrModel = putSnap.mid;
            }
          }
        }

        const timeToExpiryYears = Math.max(
          1 / 365,
          daysBetweenDates(et.tradeDateEt, lot.expiration) / 365,
        );

        const evaluation = evaluateEarlyAssignmentExDivRisk({
          spot: Number(spotMicros) / 1_000_000,
          strike: Number(strikeMicros) / 1_000_000,
          timeToExpiryYears,
          dividendAmount: calendarEntry.dividendAmount,
          riskFreeRate: calendarEntry.riskFreeRate,
          volatility: calendarEntry.volatility,
          ...(calendarEntry.dividendYield !== undefined ? { dividendYield: calendarEntry.dividendYield } : {}),
          ...(putAsk !== null ? { putAsk } : {}),
          ...(putMidOrModel !== null ? { putMidOrModel } : {}),
        });

        if (evaluation.status === 'WARN') {
          const alert = this.pushAlert(`EXDIV_WARN:${lot.lotId}:${et.tradeDateEt}`, {
            kind: 'EARLY_ASSIGNMENT_WARN',
            severity: 'WARN',
            underlying: lot.underlying,
            symbol: lot.symbol,
            ...(lot.strategyId !== null ? { strategyId: lot.strategyId } : {}),
            message: `T-1 Ex-Div warning on short Call ${lot.symbol}: holdComparison=${evaluation.holdComparisonValue.toFixed(4)} < 1.25*D`,
            occurredAtUtcMs: evalNowMs,
          });
          if (alert !== null) newAlerts.push(alert);
        } else if (evaluation.status === 'CRITICAL_ASSIGNMENT_RISK') {
          const alert = this.pushAlert(`EXDIV_CRIT:${lot.lotId}:${et.tradeDateEt}`, {
            kind: 'EARLY_ASSIGNMENT_CRITICAL',
            severity: 'CRITICAL',
            underlying: lot.underlying,
            symbol: lot.symbol,
            ...(lot.strategyId !== null ? { strategyId: lot.strategyId } : {}),
            message: `T-1 Ex-Div critical assignment risk on short Call ${lot.symbol}: holdComparison=${evaluation.holdComparisonValue.toFixed(4)} < D=${calendarEntry.dividendAmount.toFixed(4)}`,
            occurredAtUtcMs: evalNowMs,
            details: {
              dividendNetAdvantage: evaluation.dividendNetAdvantage,
              crrConfirmsEarlyExercise: evaluation.crrConfirmsEarlyExercise,
            },
          });
          if (alert !== null) newAlerts.push(alert);

          if (et.minuteOfDay >= this.config.exDivCloseAssignMinuteEt) {
            this.broker.settleOptionLotPhysical({
              lotId: lot.lotId,
              strikeMicros,
              nextStatus: 'ASSIGNED',
              occurredAtUtcMs: evalNowMs,
              dividendDebitPerShareMicros: calendarEntry.dividendMicros,
              currentSpotMicros: spotMicros,
            });
            earlyAssignedLotIds.push(lot.lotId);
          }
        }
      }
    }

    // 3. OCC Expiration Settlement (>= $0.01 ITM; AM vs SOQ, PM vs 16:00 close)
    const openOptionLots = this.store.listPositionLots({
      venue: 'LOCAL_SIM',
      assetClass: 'US_OPTION',
      status: 'OPEN',
    });

    for (const lot of openOptionLots) {
      if (lot.signedQty === 0n || lot.expiration === undefined) continue;
      const desc = this.broker.describeContract(lot.symbol);
      const readyByClock =
        lot.expiration < et.tradeDateEt ||
        (lot.expiration === et.tradeDateEt &&
          (desc.settlementTime === 'AM'
            ? et.minuteOfDay >= 9 * 60 + 30
            : et.minuteOfDay >= 16 * 60));
      if (!readyByClock) continue;

      const explicitSettle = this.getSettlementSpotMicrosHook?.(
        lot.underlying,
        lot.expiration,
        desc.settlementTime,
        evalNowMs,
      );
      const settleSpotMicros =
        explicitSettle ??
        (desc.settlementTime === 'PM' ? this.resolveSpotMicros(lot.underlying, evalNowMs) : null);

      if (settleSpotMicros === null || settleSpotMicros <= 0n) continue;

      const strikeMicros = lot.strikeMicros ?? desc.strikeMicros;
      if (strikeMicros === undefined || strikeMicros <= 0n) continue;

      const intrinsic =
        lot.optionType === 'C'
          ? settleSpotMicros > strikeMicros
            ? settleSpotMicros - strikeMicros
            : 0n
          : strikeMicros > settleSpotMicros
            ? strikeMicros - settleSpotMicros
            : 0n;

      if (intrinsic < this.config.occItmThresholdMicros) {
        this.broker.expireOptionLotWorthless({
          lotId: lot.lotId,
          occurredAtUtcMs: evalNowMs,
        });
        settledLotIds.push(lot.lotId);
      } else if (desc.settlementType === 'CASH') {
        this.broker.settleOptionLotCash({
          lotId: lot.lotId,
          settlementSpotMicros: settleSpotMicros,
          intrinsicPerShareMicros: intrinsic,
          nextStatus: lot.signedQty > 0n ? 'EXERCISED' : 'ASSIGNED',
          occurredAtUtcMs: evalNowMs,
        });
        settledLotIds.push(lot.lotId);
      } else {
        this.broker.settleOptionLotPhysical({
          lotId: lot.lotId,
          strikeMicros,
          nextStatus: lot.signedQty > 0n ? 'EXERCISED' : 'ASSIGNED',
          occurredAtUtcMs: evalNowMs,
          currentSpotMicros: settleSpotMicros,
        });
        settledLotIds.push(lot.lotId);
      }
    }

    // 4. FINRA 4210 Intraday Margin Deficit Alert
    const postAccount = await this.broker.getAccount();
    if (postAccount.intradayMarginDeficitMicros > 0n) {
      const alert = this.pushAlert(`IMD:${et.tradeDateEt}:${postAccount.intradayMarginDeficitMicros.toString()}`, {
        kind: 'INTRADAY_MARGIN_DEFICIT',
        severity: 'CRITICAL',
        underlying: 'PORTFOLIO',
        message: `FINRA 4210 Intraday Margin Deficit active: $${formatMicrosToDecimal(postAccount.intradayMarginDeficitMicros)}`,
        occurredAtUtcMs: evalNowMs,
        details: {
          intradayMarginDeficitUsd: formatMicrosToDecimal(postAccount.intradayMarginDeficitMicros),
          excessLiquidityUsd: formatMicrosToDecimal(postAccount.excessLiquidityMicros),
        },
      });
      if (alert !== null) newAlerts.push(alert);
    }

    return {
      evaluatedAtUtcMs: evalNowMs,
      tradeDateEt: et.tradeDateEt,
      newAlerts,
      autoLiquidatedStrategyIds,
      settledLotIds,
      earlyAssignedLotIds,
    };
  }
}
