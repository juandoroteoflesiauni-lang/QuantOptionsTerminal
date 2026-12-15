import type { ExchangeFeeProfile, Micros } from './brokerContract.js';
import { isValidCalendarDate } from './occ.js';

export const IBKR_PRO_TIERED_MIN_LEG_COMMISSION_MICROS: Micros = 1_000_000n;
export const IBKR_DEFAULT_ORF_MICROS_PER_CONTRACT: Micros = 15_000n;
export const IBKR_CAT_MICROS_PER_CONTRACT: Micros = 300n;
export const OCC_CLEARING_FEE_STANDARD_MICROS_PER_CONTRACT: Micros = 25_000n;
export const FINRA_TAF_OPTION_SELL_MICROS_PER_CONTRACT: Micros = 3_290n;
export const FINRA_TAF_EQUITY_SELL_MICROS_PER_SHARE: Micros = 195n;
export const FINRA_TAF_EQUITY_MAX_MICROS: Micros = 9_790_000n;

/**
 * SEC Section 31 rate numerator for `ceil(notional_usd * 20.60 / 1_000_000)` rounded up to whole cents:
 * `ceil(q * M * p_micros * 206 / 10^11) * 10_000n`.
 */
export const SEC_SECTION_31_DEFAULT_NUMERATOR = 206n;
export const SEC_SECTION_31_DEFAULT_DENOMINATOR = 100_000_000_000n;

export const OCC_FEE_HOLIDAY_START = '2026-12-01';
export const OCC_FEE_HOLIDAY_END = '2026-12-31';
export const FINRA_TAF_FEE_HOLIDAY_START = '2026-10-01';
export const FINRA_TAF_FEE_HOLIDAY_END = '2026-12-31';

export interface FeeScheduleParams {
  readonly tradeDate: string;
  readonly occFeeHolidayActive: boolean;
  readonly tafFeeHolidayActive: boolean;
  readonly occFeePerContractMicros: Micros;
  readonly orfFeePerContractMicros: Micros;
  readonly catFeePerContractMicros: Micros;
  readonly tafOptionSellPerContractMicros: Micros;
  readonly tafEquitySellPerShareMicros: Micros;
  readonly tafEquityMaxPerTradeMicros: Micros;
  readonly sec31RateNumerator: bigint;
  readonly sec31RateDenominator: bigint;
  readonly minPerLegCommissionMicros: Micros;
  readonly exchangeFeeRatesMicros: Readonly<Record<ExchangeFeeProfile, Micros>>;
}

export interface FeeScheduleOverrides {
  readonly orfFeePerContractMicros?: Micros;
  readonly catFeePerContractMicros?: Micros;
  readonly occFeePerContractMicros?: Micros;
  readonly minPerLegCommissionMicros?: Micros;
  readonly sec31RateNumerator?: bigint;
  readonly sec31RateDenominator?: bigint;
}

export const EXCHANGE_FEE_RATE_BY_PROFILE: Readonly<Record<ExchangeFeeProfile, Micros>> = Object.freeze({
  CONSERVATIVE_TAKER: 250_000n,
  PRO_RATA_NEUTRAL: 0n,
  PASSIVE_MAKER: -200_000n,
});

/**
 * Resolves the civil-date-parameterized US options & assigned-equity fee schedule.
 * Respects Dec 2026 fee holidays (SR-OCC-2026-012 for OCC, SR-FINRA-2026-021 for TAF)
 * and 2027 statutory reversion (`$0.025/ct` OCC, `$0.00329/ct` / `$0.000195/sh` TAF).
 */
export function resolveFeeScheduleForDate(
  tradeDate: string,
  overrides: FeeScheduleOverrides = {},
): FeeScheduleParams {
  if (!isValidCalendarDate(tradeDate)) {
    throw new RangeError('INVALID_TRADE_DATE');
  }

  const occFeeHolidayActive =
    tradeDate >= OCC_FEE_HOLIDAY_START && tradeDate <= OCC_FEE_HOLIDAY_END;
  const tafFeeHolidayActive =
    tradeDate >= FINRA_TAF_FEE_HOLIDAY_START && tradeDate <= FINRA_TAF_FEE_HOLIDAY_END;

  const baseOcc = overrides.occFeePerContractMicros ?? OCC_CLEARING_FEE_STANDARD_MICROS_PER_CONTRACT;
  const baseOrf = overrides.orfFeePerContractMicros ?? IBKR_DEFAULT_ORF_MICROS_PER_CONTRACT;
  const baseCat = overrides.catFeePerContractMicros ?? IBKR_CAT_MICROS_PER_CONTRACT;
  const minCommission =
    overrides.minPerLegCommissionMicros ?? IBKR_PRO_TIERED_MIN_LEG_COMMISSION_MICROS;
  const sec31RateNumerator = overrides.sec31RateNumerator ?? SEC_SECTION_31_DEFAULT_NUMERATOR;
  const sec31RateDenominator = overrides.sec31RateDenominator ?? SEC_SECTION_31_DEFAULT_DENOMINATOR;

  if (
    baseOcc < 0n ||
    baseOrf < 0n ||
    baseCat < 0n ||
    minCommission < 0n ||
    sec31RateNumerator < 0n ||
    sec31RateDenominator <= 0n
  ) {
    throw new RangeError('INVALID_FEE_SCHEDULE_PARAM');
  }

  return {
    tradeDate,
    occFeeHolidayActive,
    tafFeeHolidayActive,
    occFeePerContractMicros: occFeeHolidayActive ? 0n : baseOcc,
    orfFeePerContractMicros: baseOrf,
    catFeePerContractMicros: baseCat,
    tafOptionSellPerContractMicros: tafFeeHolidayActive
      ? 0n
      : FINRA_TAF_OPTION_SELL_MICROS_PER_CONTRACT,
    tafEquitySellPerShareMicros: tafFeeHolidayActive ? 0n : FINRA_TAF_EQUITY_SELL_MICROS_PER_SHARE,
    tafEquityMaxPerTradeMicros: FINRA_TAF_EQUITY_MAX_MICROS,
    sec31RateNumerator,
    sec31RateDenominator,
    minPerLegCommissionMicros: minCommission,
    exchangeFeeRatesMicros: EXCHANGE_FEE_RATE_BY_PROFILE,
  };
}
