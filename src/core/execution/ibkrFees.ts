import type { ExchangeFeeProfile, FeeBreakdownMicros, Micros } from './brokerContract.js';
import { resolveFeeScheduleForDate, type FeeScheduleOverrides, type FeeScheduleParams } from './feeSchedule.js';

export interface IbkrLegFeeInput {
  readonly symbol: string;
  readonly assetClass: 'US_OPTION' | 'US_EQUITY';
  readonly side: 'buy' | 'sell';
  readonly quantity: number;
  readonly multiplier: number;
  readonly fillPriceMicros: Micros;
  readonly tradeDate: string;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly isIndex?: boolean;
  readonly isExerciseOrAssignment?: boolean;
  readonly monthlyCumulativeContracts?: number;
  readonly priorCumulativeQty?: number;
  readonly priorCumulativeCommissionChargedMicros?: Micros;
  readonly isModifiedRemainderAfterPartialFill?: boolean;
  readonly scheduleOverrides?: FeeScheduleOverrides;
}

export interface IbkrComboLegFeeSpec {
  readonly symbol: string;
  readonly assetClass: 'US_OPTION' | 'US_EQUITY';
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly multiplier: number;
  readonly fillPriceMicros: Micros;
  readonly isIndex?: boolean;
  readonly priorCumulativeQty?: number;
  readonly priorCumulativeCommissionChargedMicros?: Micros;
  readonly isModifiedRemainderAfterPartialFill?: boolean;
}

export interface IbkrComboFeeInput {
  readonly filledOrderQty: number;
  readonly legs: readonly IbkrComboLegFeeSpec[];
  readonly tradeDate: string;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly monthlyCumulativeContracts?: number;
  readonly scheduleOverrides?: FeeScheduleOverrides;
}

export interface IbkrComboFeeResult {
  readonly orderFees: FeeBreakdownMicros;
  readonly legFees: readonly FeeBreakdownMicros[];
}

/**
 * IBKR Pro Tiered option base commission rate per contract (in Micros).
 * Defaults to tier `<= 10_000` contracts/month (`$0.25 / $0.50 / $0.65`).
 */
export function resolveIbkrProTieredOptionRateMicros(
  optionPremiumMicros: Micros,
  monthlyCumulativeContracts = 0,
): Micros {
  if (optionPremiumMicros < 0n) {
    throw new RangeError('INVALID_OPTION_PREMIUM');
  }
  if (!Number.isSafeInteger(monthlyCumulativeContracts) || monthlyCumulativeContracts < 0) {
    throw new RangeError('INVALID_MONTHLY_VOLUME');
  }

  if (monthlyCumulativeContracts <= 10_000) {
    if (optionPremiumMicros < 50_000n) {
      return 250_000n;
    }
    if (optionPremiumMicros < 100_000n) {
      return 500_000n;
    }
    return 650_000n;
  }

  if (monthlyCumulativeContracts <= 50_000) {
    if (optionPremiumMicros < 50_000n) {
      return 250_000n;
    }
    if (optionPremiumMicros < 100_000n) {
      return 400_000n;
    }
    return 500_000n;
  }

  if (monthlyCumulativeContracts <= 100_000) {
    if (optionPremiumMicros < 50_000n) {
      return 150_000n;
    }
    return 250_000n;
  }

  return 150_000n;
}

/**
 * Exact integer ceiling SEC Section 31 fee in Micros on covered US sales:
 * `ceil(q * M * p_micros * num / den) * 10_000n` (default `206 / 10^11` = `$20.60 / $1M`).
 */
export function computeSecSection31FeeMicros(
  quantity: number,
  multiplier: number,
  priceMicros: Micros,
  side: 'buy' | 'sell',
  schedule: Pick<FeeScheduleParams, 'sec31RateNumerator' | 'sec31RateDenominator'>,
): Micros {
  if (side !== 'sell') {
    return 0n;
  }
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new RangeError('INVALID_QUANTITY');
  }
  if (!Number.isSafeInteger(multiplier) || multiplier <= 0) {
    throw new RangeError('INVALID_MULTIPLIER');
  }
  if (priceMicros < 0n) {
    throw new RangeError('INVALID_PRICE_MICROS');
  }
  const num = BigInt(quantity) * BigInt(multiplier) * priceMicros * schedule.sec31RateNumerator;
  if (num === 0n) {
    return 0n;
  }
  const den = schedule.sec31RateDenominator;
  const wholeCents = (num + den - 1n) / den;
  return wholeCents * 10_000n;
}

function computeOptionSegmentCommissionMicros(
  quantity: number,
  rateMicros: Micros,
  minPerLegMicros: Micros,
  priorCumulativeQty: number,
  priorCumulativeCommissionChargedMicros: Micros | undefined,
  isModifiedRemainderAfterPartialFill: boolean,
): Micros {
  const qtyBig = BigInt(quantity);
  if (isModifiedRemainderAfterPartialFill || priorCumulativeQty === 0) {
    const raw = qtyBig * rateMicros;
    return raw >= minPerLegMicros ? raw : minPerLegMicros;
  }

  const prevQtyBig = BigInt(priorCumulativeQty);
  const prevRaw = prevQtyBig * rateMicros;
  const prevCharged =
    priorCumulativeCommissionChargedMicros ??
    (prevRaw >= minPerLegMicros ? prevRaw : minPerLegMicros);
  const nextRaw = (prevQtyBig + qtyBig) * rateMicros;
  const nextCum = nextRaw >= minPerLegMicros ? nextRaw : minPerLegMicros;
  return nextCum > prevCharged ? nextCum - prevCharged : 0n;
}

/**
 * Computes exact IBKR Pro Tiered fees for a single option or equity leg execution,
 * enforcing individual per-leg `$1.00` minimums, exchange maker/taker profiles,
 * civil-date fee holidays, and exercise/assignment SEC 31 + TAF handling.
 */
export function computeIbkrLegExecutionFees(input: IbkrLegFeeInput): FeeBreakdownMicros {
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) {
    throw new RangeError('INVALID_EXECUTION_QUANTITY');
  }
  if (!Number.isSafeInteger(input.multiplier) || input.multiplier <= 0) {
    throw new RangeError('INVALID_MULTIPLIER');
  }
  if (input.fillPriceMicros < 0n) {
    throw new RangeError('INVALID_FILL_PRICE_MICROS');
  }
  const priorQty = input.priorCumulativeQty ?? 0;
  if (!Number.isSafeInteger(priorQty) || priorQty < 0) {
    throw new RangeError('INVALID_PRIOR_QTY');
  }

  const schedule = resolveFeeScheduleForDate(input.tradeDate, input.scheduleOverrides);
  const isExerciseOrAssignment = input.isExerciseOrAssignment === true;
  const sec31FeeMicros = computeSecSection31FeeMicros(
    input.quantity,
    input.multiplier,
    input.fillPriceMicros,
    input.side,
    schedule,
  );

  if (input.assetClass === 'US_EQUITY') {
    const shares = BigInt(input.quantity) * BigInt(input.multiplier);
    const rawTaf =
      input.side === 'sell' ? shares * schedule.tafEquitySellPerShareMicros : 0n;
    const tafFeeMicros =
      rawTaf > schedule.tafEquityMaxPerTradeMicros ? schedule.tafEquityMaxPerTradeMicros : rawTaf;
    const commissionBaseMicros = 0n;
    const exchangeFeeMicros = 0n;
    const occFeeMicros = 0n;
    const orfFeeMicros = 0n;
    const catFeeMicros = 0n;
    const regulatoryFeeMicros = tafFeeMicros + sec31FeeMicros;
    return {
      commissionBaseMicros,
      exchangeFeeMicros,
      occFeeMicros,
      orfFeeMicros,
      catFeeMicros,
      tafFeeMicros,
      sec31FeeMicros,
      regulatoryFeeMicros,
      totalFeeMicros: commissionBaseMicros + exchangeFeeMicros + regulatoryFeeMicros,
      appliedPerLegMinFloorMicros: [0n],
    };
  }

  if (isExerciseOrAssignment) {
    return {
      commissionBaseMicros: 0n,
      exchangeFeeMicros: 0n,
      occFeeMicros: 0n,
      orfFeeMicros: 0n,
      catFeeMicros: 0n,
      tafFeeMicros: 0n,
      sec31FeeMicros: 0n,
      regulatoryFeeMicros: 0n,
      totalFeeMicros: 0n,
      appliedPerLegMinFloorMicros: [0n],
    };
  }

  const profile = input.exchangeProfile ?? 'PRO_RATA_NEUTRAL';
  const rateMicros = resolveIbkrProTieredOptionRateMicros(
    input.fillPriceMicros,
    input.monthlyCumulativeContracts ?? 0,
  );
  const commissionBaseMicros = computeOptionSegmentCommissionMicros(
    input.quantity,
    rateMicros,
    schedule.minPerLegCommissionMicros,
    priorQty,
    input.priorCumulativeCommissionChargedMicros,
    input.isModifiedRemainderAfterPartialFill === true,
  );
  const qtyBig = BigInt(input.quantity);
  const exchangeFeeMicros = qtyBig * schedule.exchangeFeeRatesMicros[profile];
  const occFeeMicros = qtyBig * schedule.occFeePerContractMicros;
  const orfFeeMicros = qtyBig * schedule.orfFeePerContractMicros;
  const catFeeMicros = qtyBig * schedule.catFeePerContractMicros;
  const tafFeeMicros =
    input.side === 'sell' && input.isIndex !== true
      ? qtyBig * schedule.tafOptionSellPerContractMicros
      : 0n;
  const regulatoryFeeMicros =
    occFeeMicros + orfFeeMicros + catFeeMicros + tafFeeMicros + sec31FeeMicros;
  const totalFeeMicros = commissionBaseMicros + exchangeFeeMicros + regulatoryFeeMicros;

  return {
    commissionBaseMicros,
    exchangeFeeMicros,
    occFeeMicros,
    orfFeeMicros,
    catFeeMicros,
    tafFeeMicros,
    sec31FeeMicros,
    regulatoryFeeMicros,
    totalFeeMicros,
    appliedPerLegMinFloorMicros: [commissionBaseMicros],
  };
}

/**
 * Computes exact multi-leg IBKR Pro Tiered execution fees, applying the `$1.00` minimum
 * commission individually to each leg before aggregating totals.
 */
export function computeIbkrComboExecutionFees(input: IbkrComboFeeInput): IbkrComboFeeResult {
  if (!Number.isSafeInteger(input.filledOrderQty) || input.filledOrderQty <= 0) {
    throw new RangeError('INVALID_FILLED_ORDER_QTY');
  }
  if (input.legs.length < 1 || input.legs.length > 4) {
    throw new RangeError('INVALID_LEG_COUNT');
  }

  const legFees: FeeBreakdownMicros[] = [];
  let commissionBaseMicros = 0n;
  let exchangeFeeMicros = 0n;
  let occFeeMicros = 0n;
  let orfFeeMicros = 0n;
  let catFeeMicros = 0n;
  let tafFeeMicros = 0n;
  let sec31FeeMicros = 0n;
  const appliedPerLegMinFloorMicros: Micros[] = [];

  for (const leg of input.legs) {
    if (!Number.isSafeInteger(leg.ratioQty) || leg.ratioQty <= 0) {
      throw new RangeError('INVALID_RATIO_QTY');
    }
    const legQty = input.filledOrderQty * leg.ratioQty;
    const fee = computeIbkrLegExecutionFees({
      symbol: leg.symbol,
      assetClass: leg.assetClass,
      side: leg.side,
      quantity: legQty,
      multiplier: leg.multiplier,
      fillPriceMicros: leg.fillPriceMicros,
      tradeDate: input.tradeDate,
      ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
      ...(leg.isIndex !== undefined ? { isIndex: leg.isIndex } : {}),
      ...(input.monthlyCumulativeContracts !== undefined
        ? { monthlyCumulativeContracts: input.monthlyCumulativeContracts }
        : {}),
      ...(leg.priorCumulativeQty !== undefined ? { priorCumulativeQty: leg.priorCumulativeQty } : {}),
      ...(leg.priorCumulativeCommissionChargedMicros !== undefined
        ? { priorCumulativeCommissionChargedMicros: leg.priorCumulativeCommissionChargedMicros }
        : {}),
      ...(leg.isModifiedRemainderAfterPartialFill !== undefined
        ? { isModifiedRemainderAfterPartialFill: leg.isModifiedRemainderAfterPartialFill }
        : {}),
      ...(input.scheduleOverrides !== undefined ? { scheduleOverrides: input.scheduleOverrides } : {}),
    });

    legFees.push(fee);
    commissionBaseMicros += fee.commissionBaseMicros;
    exchangeFeeMicros += fee.exchangeFeeMicros;
    occFeeMicros += fee.occFeeMicros;
    orfFeeMicros += fee.orfFeeMicros;
    catFeeMicros += fee.catFeeMicros;
    tafFeeMicros += fee.tafFeeMicros;
    sec31FeeMicros += fee.sec31FeeMicros;
    appliedPerLegMinFloorMicros.push(fee.commissionBaseMicros);
  }

  const regulatoryFeeMicros =
    occFeeMicros + orfFeeMicros + catFeeMicros + tafFeeMicros + sec31FeeMicros;
  const totalFeeMicros = commissionBaseMicros + exchangeFeeMicros + regulatoryFeeMicros;

  return {
    orderFees: {
      commissionBaseMicros,
      exchangeFeeMicros,
      occFeeMicros,
      orfFeeMicros,
      catFeeMicros,
      tafFeeMicros,
      sec31FeeMicros,
      regulatoryFeeMicros,
      totalFeeMicros,
      appliedPerLegMinFloorMicros,
    },
    legFees,
  };
}
