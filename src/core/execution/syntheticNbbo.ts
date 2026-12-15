import type { Micros } from './brokerContract.js';
import { roundToTickMicros } from './decimalMicros.js';
import { classifyOpraQuoteQuality, type OpraQuoteQuality } from '../opraOptionIntegrity.js';

export const DEFAULT_W_REL_MIN_MID_DENOMINATOR_MICROS: Micros = 50_000n;

export interface SyntheticNbboLegInput {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly minTickMicros: Micros;
  readonly bidMicros: Micros | null;
  readonly askMicros: Micros | null;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly quoteQuality: OpraQuoteQuality;
  readonly tradeCount60s?: number | null;
  readonly quoteAgeMs?: number | null;
}

export type SyntheticNbboRejectReason =
  | 'INVALID_LEG_COUNT'
  | 'INVALID_LEG_SPEC'
  | 'STALE_QUOTE'
  | 'LOCKED_QUOTE'
  | 'CROSSED_QUOTE'
  | 'NO_QUOTE';

export interface ValidatedNbboLeg extends SyntheticNbboLegInput {
  readonly bidMicros: Micros;
  readonly askMicros: Micros;
  readonly skippedFromZeroBidCap: boolean;
  readonly executableSize: number;
}

export type SyntheticNbboResult =
  | {
      readonly ok: false;
      readonly reason: SyntheticNbboRejectReason;
      readonly invalidLegIndices: readonly number[];
    }
  | {
      readonly ok: true;
      readonly pNatMicros: Micros;
      readonly pPassMicros: Micros;
      readonly pMidMicros: Micros;
      readonly wComboMicros: Micros;
      readonly wRel: number;
      readonly midScaleDenominatorMicros: number;
      readonly qAvail: number;
      readonly minLegTradeCount60s: number;
      readonly hasOneSidedZeroBidSellLeg: boolean;
      readonly legs: readonly ValidatedNbboLeg[];
    };

function toDollarsNumber(micros: Micros): number {
  return Number(micros) / 1_000_000;
}

/**
 * Computes synthetic multi-leg NBBO under NetDebitMicros convention (`> 0` debit paid, `< 0` credit received).
 * - Rejects `LOCKED_QUOTE`, `CROSSED_QUOTE`, `NO_QUOTE`, or stale quotes exceeding `maxQuoteAgeMs`.
 * - For `N >= 2` combos, a `SELL` leg in `ONE_SIDED_ZERO_BID` (`bid = 0, bs = 0, ask > 0`) contributes
 *   `0n` to `P_nat`, `(0 + ask) / 2` to the `w_rel` normalization denominator only, and is excluded from
 *   the `Q_avail` size bottleneck as long as at least one other leg has positive executable size.
 * - For `N = 1`, a `SELL` order on `ONE_SIDED_ZERO_BID` yields `Q_avail = 0`.
 */
export function computeSyntheticNbbo(
  legs: readonly SyntheticNbboLegInput[],
  options: { readonly maxQuoteAgeMs?: number } = {},
): SyntheticNbboResult {
  const n = legs.length;
  if (n < 1 || n > 4) {
    return { ok: false, reason: 'INVALID_LEG_COUNT', invalidLegIndices: [] };
  }

  let pNatMicros = 0n;
  let pPassMicros = 0n;
  let sumRatioTwiceMidMicros = 0n;
  let hasOneSidedZeroBidSellLeg = false;
  let minTradeCount = Number.POSITIVE_INFINITY;
  let allTradeCountsValid = true;

  const validatedLegs: ValidatedNbboLeg[] = [];
  const capCandidates: number[] = [];

  for (const [idx, leg] of legs.entries()) {
    const legSide: string = leg.side;
    if (
      (legSide !== 'buy' && legSide !== 'sell') ||
      !Number.isSafeInteger(leg.ratioQty) ||
      leg.ratioQty <= 0 ||
      leg.minTickMicros <= 0n
    ) {
      return { ok: false, reason: 'INVALID_LEG_SPEC', invalidLegIndices: [idx] };
    }

    if (options.maxQuoteAgeMs !== undefined) {
      if (
        !Number.isFinite(options.maxQuoteAgeMs) ||
        options.maxQuoteAgeMs < 0 ||
        leg.quoteAgeMs === undefined ||
        leg.quoteAgeMs === null ||
        !Number.isFinite(leg.quoteAgeMs) ||
        leg.quoteAgeMs < 0 ||
        leg.quoteAgeMs > options.maxQuoteAgeMs
      ) {
        return { ok: false, reason: 'STALE_QUOTE', invalidLegIndices: [idx] };
      }
    }

    if (leg.quoteQuality === 'LOCKED_QUOTE') {
      return { ok: false, reason: 'LOCKED_QUOTE', invalidLegIndices: [idx] };
    }
    if (leg.quoteQuality === 'CROSSED_QUOTE') {
      return { ok: false, reason: 'CROSSED_QUOTE', invalidLegIndices: [idx] };
    }
    if (leg.quoteQuality === 'NO_QUOTE' || leg.bidMicros === null || leg.askMicros === null) {
      return { ok: false, reason: 'NO_QUOTE', invalidLegIndices: [idx] };
    }
    if (leg.bidMicros < 0n || leg.askMicros <= 0n) {
      return { ok: false, reason: 'NO_QUOTE', invalidLegIndices: [idx] };
    }
    if (leg.bidMicros > leg.askMicros) {
      return { ok: false, reason: 'CROSSED_QUOTE', invalidLegIndices: [idx] };
    }
    if (leg.bidMicros === leg.askMicros) {
      return { ok: false, reason: 'LOCKED_QUOTE', invalidLegIndices: [idx] };
    }

    const derivedQuality = classifyOpraQuoteQuality(
      toDollarsNumber(leg.bidMicros),
      toDollarsNumber(leg.askMicros),
      leg.bidSize,
    );
    if (derivedQuality !== leg.quoteQuality) {
      const rejectReason: SyntheticNbboRejectReason =
        derivedQuality === 'CROSSED_QUOTE'
          ? 'CROSSED_QUOTE'
          : derivedQuality === 'LOCKED_QUOTE'
            ? 'LOCKED_QUOTE'
            : 'NO_QUOTE';
      return { ok: false, reason: rejectReason, invalidLegIndices: [idx] };
    }

    if (leg.quoteQuality === 'ONE_SIDED_ZERO_BID') {
      if (leg.bidMicros !== 0n || (leg.bidSize !== null && leg.bidSize !== 0)) {
        return { ok: false, reason: 'NO_QUOTE', invalidLegIndices: [idx] };
      }
    }

    const r = BigInt(leg.ratioQty);
    if (leg.side === 'buy') {
      pNatMicros += r * leg.askMicros;
      pPassMicros += r * leg.bidMicros;
    } else {
      pNatMicros -= r * leg.bidMicros;
      pPassMicros -= r * leg.askMicros;
    }
    sumRatioTwiceMidMicros += r * (leg.bidMicros + leg.askMicros);

    const rawExecSize = leg.side === 'buy' ? leg.askSize : leg.bidSize;
    if (rawExecSize !== null && (!Number.isSafeInteger(rawExecSize) || rawExecSize < 0)) {
      return { ok: false, reason: 'NO_QUOTE', invalidLegIndices: [idx] };
    }
    const executableSize = rawExecSize ?? 0;

    const isZeroBidSell = leg.side === 'sell' && leg.quoteQuality === 'ONE_SIDED_ZERO_BID';
    if (isZeroBidSell) {
      hasOneSidedZeroBidSellLeg = true;
    }

    const skipCap = n >= 2 && isZeroBidSell;
    if (!skipCap) {
      capCandidates.push(Math.floor(executableSize / leg.ratioQty));
    }

    if (
      leg.tradeCount60s === undefined ||
      leg.tradeCount60s === null ||
      !Number.isSafeInteger(leg.tradeCount60s) ||
      leg.tradeCount60s < 0
    ) {
      allTradeCountsValid = false;
    } else {
      minTradeCount = Math.min(minTradeCount, leg.tradeCount60s);
    }

    validatedLegs.push({
      ...leg,
      bidMicros: leg.bidMicros,
      askMicros: leg.askMicros,
      skippedFromZeroBidCap: skipCap,
      executableSize,
    });
  }

  const wComboMicros = pNatMicros - pPassMicros;
  const pMidMicros = roundToTickMicros(pNatMicros + pPassMicros, 2n, 'NEAREST_HALF_EVEN') / 2n;
  const midScaleDenominatorMicros = Math.max(
    Number(DEFAULT_W_REL_MIN_MID_DENOMINATOR_MICROS),
    0.5 * Number(sumRatioTwiceMidMicros),
  );
  const wRel = Number(wComboMicros) / midScaleDenominatorMicros;
  const qAvail = capCandidates.length === 0 ? 0 : Math.min(...capCandidates);

  return {
    ok: true,
    pNatMicros,
    pPassMicros,
    pMidMicros,
    wComboMicros,
    wRel,
    midScaleDenominatorMicros,
    qAvail,
    minLegTradeCount60s: allTradeCountsValid && Number.isFinite(minTradeCount) ? minTradeCount : Number.NaN,
    hasOneSidedZeroBidSellLeg,
    legs: validatedLegs,
  };
}

/**
 * Unclamped aggressiveness ratio `alpha(L)` under `NetDebitMicros`:
 *   - `W_combo === 0n`: `L >= P_nat ? 1.0 : 0.0`
 *   - `W_combo > 0n`: `(L - P_pass) / W_combo` (NOT clamped above `1.0`, so latency deduction
 *     `delta0 = 0.04` yields `alpha_eff = 0.96` at `L = P_nat` and permits `alpha_eff >= 1.0` above `P_nat`).
 */
export function computeComboAlpha(
  nbbo: Extract<SyntheticNbboResult, { readonly ok: true }>,
  limitNetDebitMicros: Micros,
): number {
  if (nbbo.wComboMicros === 0n) {
    return limitNetDebitMicros >= nbbo.pNatMicros ? 1.0 : 0.0;
  }
  return Number(limitNetDebitMicros - nbbo.pPassMicros) / Number(nbbo.wComboMicros);
}
