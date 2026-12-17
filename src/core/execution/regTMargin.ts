import type {
  BrokerAccountSnapshot,
  BrokerErrorCode,
  BrokerVenue,
  ContractDescriptor,
  Micros,
  WhatIfMarginPreview,
} from './brokerContract.js';

export type MarginStrategyKind =
  | 'LONG_SINGLE'
  | 'VERTICAL_DEBIT'
  | 'VERTICAL_CREDIT'
  | 'IRON_CONDOR'
  | 'CALENDAR_DEBIT_AMERICAN'
  | 'DIAGONAL_AMERICAN';

export interface MarginLegSpec {
  readonly descriptor: ContractDescriptor;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
}

export interface LongOptionMarketValueEntry {
  readonly marketValueMicros: Micros;
  readonly dteDays: number;
  readonly isStandard: boolean;
  readonly isBinary?: boolean;
  readonly hasAdditionalUnderlyings?: boolean;
}

export interface AccountMarginInput {
  readonly venue: BrokerVenue;
  readonly accountId: string;
  readonly asOfUtcMs: number;
  readonly cashBalanceMicros: Micros;
  readonly stockMarketValueMicros: Micros;
  readonly initialMarginReqMicros: Micros;
  readonly maintenanceMarginReqMicros: Micros;
  readonly openOrderReserveMicros?: Micros;
  readonly allowLeaps?: boolean;
  readonly longOptionsMarketValueMicros?: Micros;
  readonly shortOptionsMarketValueMicros?: Micros;
  readonly longOptionsMarketValueEntries?: readonly LongOptionMarketValueEntry[];
}

export interface StrategyMarginRequirementResult {
  readonly ok: boolean;
  readonly strategyKind: MarginStrategyKind | 'INVALID';
  readonly multiplier: number;
  readonly initMarginReqMicros: Micros;
  readonly maintMarginReqMicros: Micros;
  readonly widthPerShareMicros: Micros;
  readonly rejectCode?: BrokerErrorCode;
  readonly rejectReason?: string;
}

export interface WhatIfRegTMarginInput {
  readonly account: AccountMarginInput;
  readonly action: 'OPEN' | 'CLOSE' | 'REDUCE' | 'ROLL';
  readonly qty: number;
  readonly legs: readonly MarginLegSpec[];
  /** Net debit per share/unit (`> 0` debit paid, `< 0` credit received). */
  readonly limitNetDebitMicros: Micros;
  readonly estimatedFeeMicros: Micros;
  /** Optional existing requirement released on `CLOSE` / `REDUCE` / `ROLL`. */
  readonly releasedMarginReqMicros?: Micros;
  /** Required post-roll Reg-T margin on `ROLL` (evaluated from resulting open strategy). */
  readonly rollNewMarginReqMicros?: Micros;
  /** Strategy kind label for `ROLL` previews (defaults to `ATOMIC_ROLL`). */
  readonly rollStrategyKind?: string;
  /** Multiplier for `ROLL` cash flow scaling (defaults to first leg descriptor multiplier). */
  readonly rollMultiplier?: number;
}

function validateStandardOptionDescriptor(
  desc: ContractDescriptor,
): { readonly code: BrokerErrorCode; readonly reason: string } | null {
  if (desc.assetClass !== 'US_OPTION') {
    return {
      code: 'INVALID_CONTRACT_SPEC',
      reason: `Expected US_OPTION contract for margin check on ${desc.symbol}`,
    };
  }
  if (
    desc.isBinary === true ||
    !desc.isStandard ||
    (desc.additionalUnderlyings !== undefined && desc.additionalUnderlyings.length > 0)
  ) {
    return {
      code: 'NON_STANDARD_OR_BINARY_CONTRACT',
      reason: `Rejected non-standard, binary, or adjusted contract ${desc.symbol}`,
    };
  }
  if (
    !Number.isSafeInteger(desc.multiplier) ||
    desc.multiplier <= 0 ||
    desc.expiration === undefined ||
    desc.expiration === '' ||
    (desc.optionType !== 'C' && desc.optionType !== 'P') ||
    desc.strikeMicros === undefined ||
    desc.strikeMicros <= 0n
  ) {
    return {
      code: 'INVALID_CONTRACT_SPEC',
      reason: `Missing canonical option contract fields on ${desc.symbol}`,
    };
  }
  return null;
}

function failStrategy(
  rejectCode: BrokerErrorCode,
  rejectReason: string,
): StrategyMarginRequirementResult {
  return {
    ok: false,
    strategyKind: 'INVALID',
    multiplier: 0,
    initMarginReqMicros: 0n,
    maintMarginReqMicros: 0n,
    widthPerShareMicros: 0n,
    rejectCode,
    rejectReason,
  };
}

/**
 * Computes long-option loan value added to Equity With Loan Value (ELV).
 * By default `allowLeaps = false` gives US options `<= 9m` (and LEAPS) `0%` loan value.
 * When `allowLeaps = true`, only standard non-binary long options with `dteDays > 270`
 * contribute `25%` of market value.
 */
export function computeOptionLoanValueMicros(
  entries: readonly LongOptionMarketValueEntry[] = [],
  allowLeaps = false,
): Micros {
  if (!allowLeaps || entries.length === 0) {
    return 0n;
  }
  let loanMicros = 0n;
  for (const entry of entries) {
    if (
      entry.isStandard &&
      entry.isBinary !== true &&
      entry.hasAdditionalUnderlyings !== true &&
      Number.isFinite(entry.dteDays) &&
      entry.dteDays > 270 &&
      entry.marketValueMicros > 0n
    ) {
      loanMicros += (entry.marketValueMicros * 25n) / 100n;
    }
  }
  return loanMicros;
}

/**
 * Pure IBKR-style Reg-T + FINRA 4210 account margin snapshot calculation.
 */
export function computeBrokerAccountSnapshot(input: AccountMarginInput): BrokerAccountSnapshot {
  const openOrderReserveMicros = input.openOrderReserveMicros ?? 0n;
  const optionLoanMicros = computeOptionLoanValueMicros(
    input.longOptionsMarketValueEntries,
    input.allowLeaps === true,
  );
  const totalLongOptionsMvMicros =
    input.longOptionsMarketValueMicros ??
    (input.longOptionsMarketValueEntries ?? []).reduce(
      (sum, entry) => (entry.marketValueMicros > 0n ? sum + entry.marketValueMicros : sum),
      0n,
    );
  const shortOptionsMarketValueMicros = input.shortOptionsMarketValueMicros ?? 0n;
  const equityWithLoanMicros =
    input.cashBalanceMicros + input.stockMarketValueMicros + optionLoanMicros;
  const netLiquidationMicros =
    input.cashBalanceMicros +
    input.stockMarketValueMicros +
    totalLongOptionsMvMicros +
    shortOptionsMarketValueMicros;
  const availableFundsMicros =
    equityWithLoanMicros - input.initialMarginReqMicros - openOrderReserveMicros;
  const excessLiquidityMicros = equityWithLoanMicros - input.maintenanceMarginReqMicros;
  const intradayMarginDeficitMicros =
    excessLiquidityMicros < 0n ? -excessLiquidityMicros : 0n;

  return {
    venue: input.venue,
    accountId: input.accountId,
    asOfUtcMs: input.asOfUtcMs,
    cashBalanceMicros: input.cashBalanceMicros,
    netLiquidationMicros,
    equityWithLoanMicros,
    initialMarginReqMicros: input.initialMarginReqMicros,
    maintenanceMarginReqMicros: input.maintenanceMarginReqMicros,
    openOrderReserveMicros,
    availableFundsMicros,
    excessLiquidityMicros,
    intradayMarginDeficitMicros,
    marginCallActive: excessLiquidityMicros < 0n,
  };
}

/**
 * Evaluates Reg-T initial and maintenance margin requirement for supported US option strategies:
 * `Long 1-Leg`, `Vertical Debit/Credit`, `Iron Condor`, `Calendar Debit American`, and `Diagonal American`.
 * Rejects binary/adjusted contracts, European time spreads, reverse expirations (`T_long < T_short`),
 * and naked shorts. Enforces zero double counting against Cash credit/debit flows.
 */
export function evaluateStrategyRegTMargin(
  legs: readonly MarginLegSpec[],
  qty: number,
  netDebitPerUnitMicros?: Micros,
): StrategyMarginRequirementResult {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    return failStrategy('INVALID_ORDER_INTENT', 'Order quantity must be a positive integer');
  }
  if (legs.length < 1 || legs.length > 4) {
    return failStrategy('INVALID_ORDER_INTENT', 'Supported margin structures require 1..4 legs');
  }

  let sharedUnderlying: string | null = null;
  let sharedMultiplier: number | null = null;
  const seenSymbols = new Set<string>();

  for (const leg of legs) {
    const specError = validateStandardOptionDescriptor(leg.descriptor);
    if (specError !== null) {
      return failStrategy(specError.code, specError.reason);
    }
    if (!Number.isSafeInteger(leg.ratioQty) || leg.ratioQty !== 1) {
      return failStrategy(
        'INVALID_ORDER_INTENT',
        `Unsupported ratioQty=${String(leg.ratioQty)} on ${leg.descriptor.symbol} (ratio spreads unsupported in Reg-T P1)`,
      );
    }
    if (seenSymbols.has(leg.descriptor.symbol)) {
      return failStrategy('INVALID_ORDER_INTENT', `Duplicate leg symbol ${leg.descriptor.symbol}`);
    }
    seenSymbols.add(leg.descriptor.symbol);

    if (sharedUnderlying === null) {
      sharedUnderlying = leg.descriptor.underlying;
      sharedMultiplier = leg.descriptor.multiplier;
    } else if (
      leg.descriptor.underlying !== sharedUnderlying ||
      leg.descriptor.multiplier !== sharedMultiplier
    ) {
      return failStrategy(
        'INVALID_CONTRACT_SPEC',
        'All legs must share identical underlying and contract multiplier',
      );
    }
  }

  const multiplier = sharedMultiplier ?? 0;
  if (multiplier <= 0) {
    return failStrategy('INVALID_CONTRACT_SPEC', 'Invalid contract multiplier');
  }
  const scale = BigInt(multiplier) * BigInt(qty);

  // 1-Leg Long Option
  if (legs.length === 1) {
    const only = legs[0];
    if (only === undefined || only.side !== 'buy') {
      return failStrategy('INVALID_ORDER_INTENT', 'Naked 1-leg short option is prohibited');
    }
    return {
      ok: true,
      strategyKind: 'LONG_SINGLE',
      multiplier,
      initMarginReqMicros: 0n,
      maintMarginReqMicros: 0n,
      widthPerShareMicros: 0n,
    };
  }

  // 2-Leg Vertical / Calendar / Diagonal
  if (legs.length === 2) {
    const buys = legs.filter((l) => l.side === 'buy');
    const sells = legs.filter((l) => l.side === 'sell');
    const longLeg = buys[0];
    const shortLeg = sells[0];
    if (buys.length !== 1 || sells.length !== 1 || longLeg === undefined || shortLeg === undefined) {
      return failStrategy('INVALID_ORDER_INTENT', '2-leg spread must contain 1 buy and 1 sell leg');
    }
    if (longLeg.descriptor.optionType !== shortLeg.descriptor.optionType) {
      return failStrategy('INVALID_ORDER_INTENT', '2-leg spread legs must share option type C/P');
    }

    const optType = longLeg.descriptor.optionType;
    const longStrike = longLeg.descriptor.strikeMicros ?? 0n;
    const shortStrike = shortLeg.descriptor.strikeMicros ?? 0n;
    const longExp = longLeg.descriptor.expiration ?? '';
    const shortExp = shortLeg.descriptor.expiration ?? '';

    if (longExp === shortExp) {
      if (longStrike === shortStrike) {
        return failStrategy('INVALID_ORDER_INTENT', 'Same-expiry vertical strikes must differ');
      }
      const isDebit =
        (optType === 'C' && longStrike < shortStrike) ||
        (optType === 'P' && longStrike > shortStrike);
      if (isDebit) {
        return {
          ok: true,
          strategyKind: 'VERTICAL_DEBIT',
          multiplier,
          initMarginReqMicros: 0n,
          maintMarginReqMicros: 0n,
          widthPerShareMicros: 0n,
        };
      }
      const width = longStrike > shortStrike ? longStrike - shortStrike : shortStrike - longStrike;
      const req = width * scale;
      return {
        ok: true,
        strategyKind: 'VERTICAL_CREDIT',
        multiplier,
        initMarginReqMicros: req,
        maintMarginReqMicros: req,
        widthPerShareMicros: width,
      };
    }

    // Time spread (`Calendar` / `Diagonal`): require T_long >= T_short and AMERICAN style.
    if (longExp < shortExp) {
      return failStrategy(
        'INVALID_ORDER_INTENT',
        `Reverse time spread prohibited: long expiration (${longExp}) precedes short (${shortExp})`,
      );
    }
    if (
      longLeg.descriptor.exerciseStyle !== 'AMERICAN' ||
      shortLeg.descriptor.exerciseStyle !== 'AMERICAN'
    ) {
      return failStrategy(
        'INVALID_CONTRACT_SPEC',
        'European calendar/diagonal time spreads are rejected in Reg-T v2',
      );
    }

    if (longStrike === shortStrike) {
      if (netDebitPerUnitMicros !== undefined && netDebitPerUnitMicros < 0n) {
        return failStrategy(
          'INVALID_ORDER_INTENT',
          'American calendar must be a debit spread (credit calendar rejected)',
        );
      }
      return {
        ok: true,
        strategyKind: 'CALENDAR_DEBIT_AMERICAN',
        multiplier,
        initMarginReqMicros: 0n,
        maintMarginReqMicros: 0n,
        widthPerShareMicros: 0n,
      };
    }

    const unprotectedWidth =
      optType === 'C'
        ? longStrike <= shortStrike
          ? 0n
          : longStrike - shortStrike
        : longStrike >= shortStrike
          ? 0n
          : shortStrike - longStrike;
    const req = unprotectedWidth * scale;
    return {
      ok: true,
      strategyKind: 'DIAGONAL_AMERICAN',
      multiplier,
      initMarginReqMicros: req,
      maintMarginReqMicros: req,
      widthPerShareMicros: unprotectedWidth,
    };
  }

  // 4-Leg Same-Expiry Iron Condor
  if (legs.length === 4) {
    const expirations = new Set(legs.map((l) => l.descriptor.expiration ?? ''));
    if (expirations.size !== 1) {
      return failStrategy('INVALID_ORDER_INTENT', 'Iron Condor requires all 4 legs in same expiry');
    }
    const putsBuy = legs.filter((l) => l.descriptor.optionType === 'P' && l.side === 'buy');
    const putsSell = legs.filter((l) => l.descriptor.optionType === 'P' && l.side === 'sell');
    const callsSell = legs.filter((l) => l.descriptor.optionType === 'C' && l.side === 'sell');
    const callsBuy = legs.filter((l) => l.descriptor.optionType === 'C' && l.side === 'buy');

    const pLong = putsBuy[0];
    const pShort = putsSell[0];
    const cShort = callsSell[0];
    const cLong = callsBuy[0];

    if (
      putsBuy.length !== 1 ||
      putsSell.length !== 1 ||
      callsSell.length !== 1 ||
      callsBuy.length !== 1 ||
      pLong === undefined ||
      pShort === undefined ||
      cShort === undefined ||
      cLong === undefined
    ) {
      return failStrategy('INVALID_ORDER_INTENT', '4-leg combo must be a standard Iron Condor');
    }

    const kPutLong = pLong.descriptor.strikeMicros ?? 0n;
    const kPutShort = pShort.descriptor.strikeMicros ?? 0n;
    const kCallShort = cShort.descriptor.strikeMicros ?? 0n;
    const kCallLong = cLong.descriptor.strikeMicros ?? 0n;

    if (kPutLong >= kPutShort || kPutShort > kCallShort || kCallShort >= kCallLong) {
      return failStrategy(
        'INVALID_ORDER_INTENT',
        'Iron Condor strikes must satisfy K_put_long < K_put_short <= K_call_short < K_call_long',
      );
    }

    const wPut = kPutShort - kPutLong;
    const wCall = kCallLong - kCallShort;
    const wEff = wPut >= wCall ? wPut : wCall;
    const req = wEff * scale;
    return {
      ok: true,
      strategyKind: 'IRON_CONDOR',
      multiplier,
      initMarginReqMicros: req,
      maintMarginReqMicros: req,
      widthPerShareMicros: wEff,
    };
  }

  return failStrategy('INVALID_ORDER_INTENT', '3-leg structures are not supported in Reg-T P1');
}

/**
 * Evaluates Reg-T margin for either a standard single-strategy structure (`evaluateStrategyRegTMargin`)
 * OR a staggered multi-expiry composite defined-risk position (e.g. an Iron Condor after rolling
 * one wing out to a later expiration while the opposite wing remains in the front expiration).
 * Under FINRA 4210, separate expirations do not share collateral, so their requirements sum.
 */
export function evaluateCompositeRegTMargin(
  legs: readonly MarginLegSpec[],
  qty: number,
  netDebitPerUnitMicros?: Micros,
): StrategyMarginRequirementResult {
  const direct = evaluateStrategyRegTMargin(legs, qty, netDebitPerUnitMicros);
  if (direct.ok || legs.length < 2) {
    return direct;
  }

  const byExpiration = new Map<string, MarginLegSpec[]>();
  let sharedUnderlying: string | null = null;
  let sharedMultiplier: number | null = null;
  for (const leg of legs) {
    const exp = leg.descriptor.expiration;
    if (exp === undefined || exp === '') {
      return direct;
    }
    if (sharedUnderlying === null) {
      sharedUnderlying = leg.descriptor.underlying;
      sharedMultiplier = leg.descriptor.multiplier;
    } else if (
      leg.descriptor.underlying !== sharedUnderlying ||
      leg.descriptor.multiplier !== sharedMultiplier
    ) {
      return direct;
    }
    const bucket = byExpiration.get(exp);
    if (bucket === undefined) {
      byExpiration.set(exp, [leg]);
    } else {
      bucket.push(leg);
    }
  }
  if (byExpiration.size < 2) {
    return direct;
  }

  let totalInit = 0n;
  let totalMaint = 0n;
  let totalWidth = 0n;
  for (const groupLegs of byExpiration.values()) {
    const groupRes = evaluateStrategyRegTMargin(groupLegs, qty);
    if (!groupRes.ok) {
      return direct;
    }
    totalInit += groupRes.initMarginReqMicros;
    totalMaint += groupRes.maintMarginReqMicros;
    totalWidth += groupRes.widthPerShareMicros;
  }

  return {
    ok: true,
    strategyKind: 'IRON_CONDOR',
    multiplier: sharedMultiplier ?? 100,
    initMarginReqMicros: totalInit,
    maintMarginReqMicros: totalMaint,
    widthPerShareMicros: totalWidth,
  };
}

/**
 * Simulates pre-trade What-If margin impact under Reg-T & FINRA 4210.
 * Under `NetDebitMicros`:
 *   `cashDelta = -(limitNetDebitMicros * M * Q) - estimatedFeeMicros`
 * For credit verticals / Iron Condors, Cash increases by `Credit - Fees` and `Init/MaintMarginReq`
 * increases by `W_eff * M * Q`, so `Delta(AvailableFunds) = -(W_eff * M * Q - Credit + Fees)`.
 */
export function evaluateWhatIfRegTMargin(input: WhatIfRegTMarginInput): WhatIfMarginPreview {
  const pre = computeBrokerAccountSnapshot(input.account);

  if (input.action === 'ROLL') {
    if (
      !Number.isSafeInteger(input.qty) ||
      input.qty <= 0 ||
      input.rollNewMarginReqMicros === undefined ||
      input.releasedMarginReqMicros === undefined
    ) {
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
        commissionEstimateMicros: input.estimatedFeeMicros,
        rejectCode: 'INVALID_ORDER_INTENT',
        rejectReason: 'ROLL margin preview requires releasedMarginReqMicros and rollNewMarginReqMicros',
      };
    }

    const multiplier = input.rollMultiplier ?? input.legs[0]?.descriptor.multiplier ?? 100;
    const cashFlowFromPrice = -(input.limitNetDebitMicros * BigInt(multiplier) * BigInt(input.qty));
    const cashBalanceAfterMicros = pre.cashBalanceMicros + cashFlowFromPrice - input.estimatedFeeMicros;
    const optionLoanDeltaMicros = pre.equityWithLoanMicros - pre.cashBalanceMicros;
    const equityWithLoanAfterMicros = cashBalanceAfterMicros + optionLoanDeltaMicros;

    const initMarginChangeMicros = input.rollNewMarginReqMicros - input.releasedMarginReqMicros;
    const maintMarginChangeMicros = input.rollNewMarginReqMicros - input.releasedMarginReqMicros;
    const initialMarginReqAfterMicros =
      pre.initialMarginReqMicros + initMarginChangeMicros > 0n
        ? pre.initialMarginReqMicros + initMarginChangeMicros
        : 0n;
    const maintenanceMarginReqAfterMicros =
      pre.maintenanceMarginReqMicros + maintMarginChangeMicros > 0n
        ? pre.maintenanceMarginReqMicros + maintMarginChangeMicros
        : 0n;
    const availableFundsAfterMicros =
      equityWithLoanAfterMicros - initialMarginReqAfterMicros - pre.openOrderReserveMicros;
    const excessLiquidityAfterMicros =
      equityWithLoanAfterMicros - maintenanceMarginReqAfterMicros;
    const intradayMarginDeficitAfterMicros =
      excessLiquidityAfterMicros < 0n ? -excessLiquidityAfterMicros : 0n;

    let ok = true;
    let rejectCode: BrokerErrorCode | undefined;
    let rejectReason: string | undefined;
    if (availableFundsAfterMicros < 0n) {
      ok = false;
      rejectCode = 'INSUFFICIENT_BUYING_POWER';
      rejectReason = 'Atomic roll exceeds Reg-T AvailableFunds after margin and fees';
    } else if (excessLiquidityAfterMicros < 0n) {
      ok = false;
      rejectCode = 'INSUFFICIENT_EXCESS_LIQUIDITY';
      rejectReason = 'Atomic roll creates FINRA 4210 ExcessLiquidity deficit';
    }

    return {
      ok,
      strategyKind: input.rollStrategyKind ?? 'ATOMIC_ROLL',
      initMarginChangeMicros,
      maintMarginChangeMicros,
      cashBalanceAfterMicros,
      equityWithLoanAfterMicros,
      initialMarginReqAfterMicros,
      maintenanceMarginReqAfterMicros,
      availableFundsAfterMicros,
      excessLiquidityAfterMicros,
      intradayMarginDeficitAfterMicros,
      commissionEstimateMicros: input.estimatedFeeMicros,
      ...(rejectCode !== undefined ? { rejectCode } : {}),
      ...(rejectReason !== undefined ? { rejectReason } : {}),
    };
  }

  const effectiveLegs =
    input.action === 'CLOSE' || input.action === 'REDUCE'
      ? input.legs.map((leg) => ({
          ...leg,
          side: leg.side === 'buy' ? ('sell' as const) : ('buy' as const),
        }))
      : input.legs;
  const strategy = evaluateStrategyRegTMargin(
    effectiveLegs,
    input.qty,
    input.action === 'OPEN' ? input.limitNetDebitMicros : undefined,
  );

  if (!strategy.ok) {
    return {
      ok: false,
      strategyKind: strategy.strategyKind,
      initMarginChangeMicros: 0n,
      maintMarginChangeMicros: 0n,
      cashBalanceAfterMicros: pre.cashBalanceMicros,
      equityWithLoanAfterMicros: pre.equityWithLoanMicros,
      initialMarginReqAfterMicros: pre.initialMarginReqMicros,
      maintenanceMarginReqAfterMicros: pre.maintenanceMarginReqMicros,
      availableFundsAfterMicros: pre.availableFundsMicros,
      excessLiquidityAfterMicros: pre.excessLiquidityMicros,
      intradayMarginDeficitAfterMicros: pre.intradayMarginDeficitMicros,
      commissionEstimateMicros: input.estimatedFeeMicros,
      ...(strategy.rejectCode !== undefined ? { rejectCode: strategy.rejectCode } : {}),
      ...(strategy.rejectReason !== undefined ? { rejectReason: strategy.rejectReason } : {}),
    };
  }

  const cashFlowFromPrice = -(input.limitNetDebitMicros * BigInt(strategy.multiplier) * BigInt(input.qty));
  const cashBalanceAfterMicros = pre.cashBalanceMicros + cashFlowFromPrice - input.estimatedFeeMicros;
  const optionLoanDeltaMicros =
    pre.equityWithLoanMicros - pre.cashBalanceMicros; // Existing stock MV + LEAPS loan value
  const equityWithLoanAfterMicros = cashBalanceAfterMicros + optionLoanDeltaMicros;

  const initMarginChangeMicros =
    input.action === 'OPEN'
      ? strategy.initMarginReqMicros
      : -(input.releasedMarginReqMicros ?? strategy.initMarginReqMicros);
  const maintMarginChangeMicros =
    input.action === 'OPEN'
      ? strategy.maintMarginReqMicros
      : -(input.releasedMarginReqMicros ?? strategy.maintMarginReqMicros);

  const initialMarginReqAfterMicros =
    pre.initialMarginReqMicros + initMarginChangeMicros > 0n
      ? pre.initialMarginReqMicros + initMarginChangeMicros
      : 0n;
  const maintenanceMarginReqAfterMicros =
    pre.maintenanceMarginReqMicros + maintMarginChangeMicros > 0n
      ? pre.maintenanceMarginReqMicros + maintMarginChangeMicros
      : 0n;

  const availableFundsAfterMicros =
    equityWithLoanAfterMicros - initialMarginReqAfterMicros - pre.openOrderReserveMicros;
  const excessLiquidityAfterMicros =
    equityWithLoanAfterMicros - maintenanceMarginReqAfterMicros;
  const intradayMarginDeficitAfterMicros =
    excessLiquidityAfterMicros < 0n ? -excessLiquidityAfterMicros : 0n;

  let ok = true;
  let rejectCode: BrokerErrorCode | undefined;
  let rejectReason: string | undefined;

  if (input.action === 'OPEN') {
    if (availableFundsAfterMicros < 0n) {
      ok = false;
      rejectCode = 'INSUFFICIENT_BUYING_POWER';
      rejectReason = 'Order exceeds Reg-T AvailableFunds after margin and fees';
    } else if (excessLiquidityAfterMicros < 0n) {
      ok = false;
      rejectCode = 'INSUFFICIENT_EXCESS_LIQUIDITY';
      rejectReason = 'Order creates FINRA 4210 ExcessLiquidity deficit';
    }
  }

  return {
    ok,
    strategyKind: strategy.strategyKind,
    initMarginChangeMicros,
    maintMarginChangeMicros,
    cashBalanceAfterMicros,
    equityWithLoanAfterMicros,
    initialMarginReqAfterMicros,
    maintenanceMarginReqAfterMicros,
    availableFundsAfterMicros,
    excessLiquidityAfterMicros,
    intradayMarginDeficitAfterMicros,
    commissionEstimateMicros: input.estimatedFeeMicros,
    ...(rejectCode !== undefined ? { rejectCode } : {}),
    ...(rejectReason !== undefined ? { rejectReason } : {}),
  };
}
