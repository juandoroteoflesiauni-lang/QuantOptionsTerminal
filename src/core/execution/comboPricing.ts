import { percentOf, roundToTickMicros } from './decimalMicros.js';
import { isLegSide } from './types.js';
import type { LegSide, PriceType } from './types.js';

export interface ComboQuoteLeg {
  readonly side: LegSide;
  readonly ratioQty: number;
  readonly bidMicros: bigint | null;
  readonly askMicros: bigint | null;
}

type QuoteFailure = { readonly ok: false; readonly reason: 'MISSING_OR_CROSSED_OPRA_QUOTE';
  readonly invalidLegIndices: readonly number[] }
  | { readonly ok: false; readonly reason: 'INVALID_COMBO_LEGS' };

export interface ComboPricing {
  readonly ok: true;
  /** The signed cash flows are per share, with credits positive. */
  readonly naturalSigned: bigint;
  readonly passiveSigned: bigint;
  readonly midSigned: bigint;
  readonly priceType: PriceType | null;
  readonly comboBidAbs: bigint | null;
  readonly comboMidAbs: bigint | null;
  readonly comboAskAbs: bigint | null;
  readonly comboSpreadAbs: bigint;
  readonly spreadPctOfMid: number | null;
}

export type ComboPricingResult = ComboPricing | QuoteFailure;

export function computeComboPricing(legs: readonly ComboQuoteLeg[]): ComboPricingResult {
  const invalidLegIndices: number[] = [];
  let invalidLeg = legs.length === 0;
  let naturalSigned = 0n;
  let passiveSigned = 0n;

  for (const [index, leg] of legs.entries()) {
    const { side, ratioQty, bidMicros, askMicros } = leg;
    if (bidMicros === null || askMicros === null || bidMicros <= 0n || askMicros < bidMicros) {
      invalidLegIndices.push(index);
    } else if (!Number.isSafeInteger(ratioQty) || ratioQty < 1 || !isLegSide(side)) {
      invalidLeg = true;
    } else if (side === 'buy') {
      naturalSigned -= BigInt(ratioQty) * askMicros;
      passiveSigned -= BigInt(ratioQty) * bidMicros;
    } else {
      naturalSigned += BigInt(ratioQty) * bidMicros;
      passiveSigned += BigInt(ratioQty) * askMicros;
    }
  }
  if (invalidLegIndices.length > 0) {
    return { ok: false, reason: 'MISSING_OR_CROSSED_OPRA_QUOTE', invalidLegIndices };
  }
  if (invalidLeg) return { ok: false, reason: 'INVALID_COMBO_LEGS' };

  const twiceMid = naturalSigned + passiveSigned;
  const midSigned = roundToTickMicros(twiceMid, 2n, 'NEAREST_HALF_EVEN') / 2n;
  const comboSpreadAbs = passiveSigned - naturalSigned;
  const priceType = naturalSigned >= 0n && passiveSigned > 0n ? 'CREDIT'
    : naturalSigned < 0n && passiveSigned <= 0n ? 'DEBIT' : null;
  const absMid = twiceMid < 0n ? -twiceMid : twiceMid;
  return {
    ok: true, naturalSigned, passiveSigned, midSigned, priceType, comboSpreadAbs,
    comboBidAbs: priceType === 'CREDIT' ? naturalSigned : priceType === 'DEBIT' ? -passiveSigned : null,
    comboMidAbs: priceType === 'CREDIT' ? midSigned : priceType === 'DEBIT' ? -midSigned : null,
    comboAskAbs: priceType === 'CREDIT' ? passiveSigned : priceType === 'DEBIT' ? -naturalSigned : null,
    spreadPctOfMid: percentOf(2n * comboSpreadAbs, absMid),
  };
}

export type ComboCloseValuation = QuoteFailure | { readonly ok: false; readonly reason: 'INVALID_ORDER_QTY' }
  | { readonly ok: true;
      /** Closing debit per share, negative if closing produces a cash credit. */
      readonly currentMidCloseDebit: bigint;
      readonly currentNaturalCloseDebit: bigint;
      /** Total P&L across all requested contracts, inclusive of the multiplier. */
      readonly unrealizedPnlMid: bigint | null;
      readonly unrealizedPnlNatural: bigint | null;
      readonly creditCapturedPct: number | null };

export function computeComboCloseValuation(
  openLegsWithQuotes: readonly ComboQuoteLeg[], entryNetPriceSignedMicros: bigint | null, qty: number,
): ComboCloseValuation {
  // Reversing every leg also reverses the executable ends of the band.
  const open = computeComboPricing(openLegsWithQuotes);
  if (!open.ok) return open;
  if (!Number.isSafeInteger(qty) || qty < 1) return { ok: false, reason: 'INVALID_ORDER_QTY' };
  const shares = 100n * BigInt(qty);
  const entry = entryNetPriceSignedMicros;
  const twiceMid = open.naturalSigned + open.passiveSigned;
  return {
    ok: true,
    currentMidCloseDebit: open.midSigned,
    currentNaturalCloseDebit: open.passiveSigned,
    unrealizedPnlMid: entry === null ? null : (2n * entry - twiceMid) * (shares / 2n),
    unrealizedPnlNatural: entry === null ? null : (entry - open.passiveSigned) * shares,
    creditCapturedPct: entry !== null && entry > 0n ? percentOf(2n * entry - twiceMid, 2n * entry) : null,
  };
}
