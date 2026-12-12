import { DEFAULT_MIN_SPREAD_DEBIT, type LiquiditySemaphore } from '../../../../src/core/options/verticalSpreads.js';
import type { CreditStructureCandidate, CreditStructureKind } from '../../../../src/core/terminal/structureOptimizer.js';

export type SpreadCellMetric = {
  readonly side: 'CALL' | 'PUT';
  readonly longPrice: number;
  readonly shortPrice: number;
  readonly longStrike: number;
  readonly shortStrike: number;
  readonly widthBases: 1 | 2 | 3 | 4;
  readonly widthArs: number;
  readonly debit: number;
  readonly maxProfit: number;
  readonly ratio: number;
  readonly breakeven: number;
  readonly beDistPct: number;
  readonly probBePct: number;
  readonly edgePct: number;
  readonly usesEodRef: boolean;
  readonly bidAskPctOfMid: number;
  readonly liquiditySemaphore: LiquiditySemaphore;
  readonly eligibleForAutoRanking: boolean;
};

export type SpreadSort = 'liquidity' | 'risk' | 'return' | 'probability' | 'ev';

export interface SpreadLeg {
  readonly strike: number;
  /** Number of options in one structure, positive when bought. */
  readonly quantity: number;
  readonly contractType: 'call' | 'put';
  /** Execution price per share. */
  readonly price: number;
}

export interface SpreadRow {
  /** Unique within one underlying and expiry. */
  readonly id: string;
  readonly mode: 'DEBIT' | 'CREDIT';
  readonly kind: SpreadCellMetric['side'] | CreditStructureKind;
  readonly label: string;
  readonly legs: readonly SpreadLeg[];
  readonly multiplier: number;
  /** Unsigned debit or credit per share, before fees. */
  readonly premium: number;
  /** Maximum loss and gain per structure, both unsigned. EV is signed. */
  readonly risk: number;
  readonly gain: number;
  readonly ev: number;
  /** Underlying prices, never multiplied by the lot size. */
  readonly breakevens: readonly number[];
  readonly probPct: number;
  readonly rewardRisk: number;
  readonly bidAskPct: number;
  readonly eligibleForAutoRanking: boolean;
}

export interface SpreadChart {
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly series: readonly {
    readonly id: string;
    readonly points: readonly { readonly price: number; readonly pnl: number }[];
  }[];
}

export function debitRow(cell: SpreadCellMetric, multiplier: number): SpreadRow {
  const call = cell.side === 'CALL';
  const contractType = call ? 'call' : 'put';
  const lot = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : Number.NaN;
  return {
    id: `${cell.side}|${cell.longStrike}|${cell.shortStrike}|${cell.widthBases}`,
    mode: 'DEBIT',
    kind: cell.side,
    label: `${call ? 'Bull Call' : 'Bear Put'} ${cell.longStrike}/${cell.shortStrike}`,
    legs: [
      { contractType, strike: cell.longStrike, quantity: 1, price: cell.longPrice },
      { contractType, strike: cell.shortStrike, quantity: -1, price: cell.shortPrice },
    ],
    multiplier: lot,
    premium: cell.debit,
    risk: cell.debit * lot,
    gain: cell.maxProfit * lot,
    // The vertical engine supplies edge in percentage points, not an expected cash flow.
    ev: Number.NaN,
    breakevens: [cell.breakeven],
    probPct: cell.probBePct,
    rewardRisk: cell.ratio,
    bidAskPct: cell.bidAskPctOfMid,
    eligibleForAutoRanking: cell.eligibleForAutoRanking && cell.debit >= DEFAULT_MIN_SPREAD_DEBIT - 1e-12,
  };
}

export function creditRow(candidate: CreditStructureCandidate, multiplier: number): SpreadRow {
  const lot = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : Number.NaN;
  return {
    id: candidate.id,
    mode: 'CREDIT',
    kind: candidate.kind,
    label: candidate.label,
    legs: candidate.legs.map(leg => ({
      contractType: leg.contractType,
      strike: leg.strike,
      quantity: leg.side === 'BUY' ? leg.quantity : -leg.quantity,
      price: leg.executionPrice,
    })),
    multiplier: lot,
    premium: candidate.netCreditPerShare,
    risk: candidate.maxLossPerShare * lot,
    gain: candidate.maxProfitPerShare * lot,
    ev: candidate.expectedValuePerShare * lot,
    breakevens: candidate.breakevens,
    probPct: candidate.pop * 100,
    rewardRisk: candidate.maxLossPerShare > 0 ? candidate.maxProfitPerShare / candidate.maxLossPerShare : Number.NaN,
    bidAskPct: candidate.bidAskPctOfMid,
    eligibleForAutoRanking: candidate.eligibleForAutoRanking,
  };
}

const sortKey = {
  liquidity: 'bidAskPct', risk: 'risk', return: 'rewardRisk', probability: 'probPct', ev: 'ev',
} as const;

/** Keep the engine's original order on ties. Missing metrics always come last. */
export function rankSpreads(rows: readonly SpreadRow[], sort: SpreadSort): SpreadRow[] {
  const key = sortKey[sort];
  const ascending = sort === 'liquidity' || sort === 'risk';
  return rows.filter(row => row.eligibleForAutoRanking).sort((a, b) => {
    const x = a[key], y = b[key];
    if (!Number.isFinite(x)) return Number.isFinite(y) ? 1 : 0;
    if (!Number.isFinite(y)) return -1;
    return ascending ? x - y : y - x;
  });
}

/** Pins store identifiers only. Resolve them against current quotes after each refresh. */
export function compareSpreads(
  active: SpreadRow | null, rows: readonly SpreadRow[], pinned: readonly string[],
): SpreadRow[] {
  const result = active ? [active] : [];
  for (const id of pinned.slice(0, 2)) {
    if (result.some(row => row.id === id)) continue;
    const reference = rows.find(row => row.id === id);
    if (reference) result.push(reference);
  }
  return result;
}

export function toggleSpreadPin(pinned: readonly string[], id: string): string[] {
  if (pinned.includes(id)) return pinned.filter(key => key !== id);
  return pinned.length < 2 ? [...pinned, id] : [...pinned];
}

/**
 * At expiration the payoff between adjacent strikes is linear. Drawing its
 * vertices, break-evens and spot needs no pricing model, IV or interpolated grid.
 * Prices are per share and the lot multiplier applies once to the full position.
 */
export function spreadChart(rows: readonly SpreadRow[], spot: number): SpreadChart | null {
  if (!Number.isFinite(spot) || spot <= 0 || rows.length === 0 || rows.length > 3) return null;
  const knots = new Set([spot]);
  for (const row of rows) {
    if (!Number.isFinite(row.multiplier) || row.multiplier <= 0 || !row.legs.length ||
        !Number.isFinite(row.premium) || row.premium < 0) return null;
    for (const leg of row.legs) {
      if (!Number.isFinite(leg.strike) || leg.strike <= 0 || !Number.isFinite(leg.price) || leg.price < 0 ||
          !Number.isFinite(leg.quantity) || leg.quantity === 0) return null;
      knots.add(leg.strike);
    }
    for (const price of row.breakevens) {
      if (Number.isFinite(price) && price >= 0) knots.add(price);
    }
  }
  const left = Math.min(...knots), right = Math.max(...knots);
  const padding = (right - left) / 8;
  if (padding <= 0) return null;
  const xMin = Math.max(0, left - padding), xMax = right + padding;
  const prices = [...knots.add(xMin).add(xMax)].sort((a, b) => a - b);
  let yMin = 0, yMax = 0;
  const series = rows.map(row => {
    const points = prices.map(price => {
      let perShare = 0;
      for (const leg of row.legs) {
        const intrinsic = leg.contractType === 'call' ? price - leg.strike : leg.strike - price;
        perShare += leg.quantity * (Math.max(0, intrinsic) - leg.price);
      }
      const pnl = perShare * row.multiplier;
      yMin = Math.min(yMin, pnl);
      yMax = Math.max(yMax, pnl);
      return { price, pnl };
    });
    return { id: row.id, points };
  });
  if (!Number.isFinite(xMax) || !Number.isFinite(yMax - yMin) || yMax <= yMin) return null;
  return { xMin, xMax, yMin, yMax, series };
}
