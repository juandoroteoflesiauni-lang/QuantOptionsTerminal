import { greeksBsm, SECONDS_PER_YEAR_365 } from './blackScholes.js';
import type { WhatIfOptionLeg } from './whatIfPayoff.js';

type Side = WhatIfOptionLeg['contractType'];
interface Identity {
  readonly strike: number;
  readonly contractType: Side;
  readonly expiryUtcSec: number;
  readonly expirationDate: string;
}
interface Contract extends Identity {
  readonly symbol: string;
  readonly iv: number | null;
  readonly ivResolution?: {
    readonly modelStatus: string;
    readonly impliedVol: number | null;
    readonly bounds: { readonly upper: number | null; readonly europeanFloor: number | null };
  };
  readonly mark?: number | null;
  readonly last?: number | null;
  readonly bid?: number | null;
  readonly ask?: number | null;
  readonly quoteAsOfUtcSec?: number | null;
  readonly ivStatus?: string;
  readonly source?: string;
  readonly contractMultiplier?: number;
  readonly exerciseStyle?: string;
}
interface UsRow extends Identity {
  readonly ticker: string;
  readonly exerciseStyle?: string;
  readonly exerciseStyleConflict?: string;
  readonly ivSource: string;
  readonly ownIv: number | null;
  readonly providerIv: number | null;
  readonly quoteTimestampUtcSec?: number | null;
  readonly ivQualityStatus?: string;
}
interface Expiry {
  readonly expiryCode: string;
  readonly expirationDate: string;
  readonly expiryUtcSec: number;
  readonly calls: readonly Contract[];
  readonly puts: readonly Contract[];
}
export interface WhatIfOrder {
  readonly expiryCode: string;
  readonly symbol?: string;
  readonly contractType: Side;
  readonly strike: number;
  readonly entryPrice: number;
  readonly quantity: number;
}
interface Chain {
  readonly market: 'AR' | 'US';
  readonly asOfUtcSec: number;
  readonly expiries: readonly Expiry[];
  readonly spot: number;
  readonly rate: number;
  readonly dividendYield: number;
  readonly contractMultiplier: number;
  /** Native AR DTOs carry the settlement adjustment in the IV bounds. */
  readonly bymaRateShift?: number;
  readonly usAsOfUtcSec?: number;
  readonly usRows?: readonly UsRow[];
  /** Cash per share, same underlying and currency as spot. */
  readonly dividends?: readonly {
    readonly publishedUtcSec: number;
    readonly exUtcSec: number;
    readonly amount: number;
  }[];
}

type Knot = { readonly delta: number; readonly iv: number };
function interpolate(knots: readonly Knot[], delta: number): number {
  const i = knots.findIndex(k => k.delta >= delta);
  const right = knots[i];
  if (right?.delta === delta) return right.iv;
  const left = knots[i - 1];
  if (!left || !right) return Number.NaN;
  return left.iv + (right.iv - left.iv) * (delta - left.delta) / (right.delta - left.delta);
}

function utc(t: number): boolean {
  return Number.isSafeInteger(t) && t > 0 && t < 1e11;
}

function resolveQuote(c: Contract, chain: Chain, rows: ReadonlyMap<string, UsRow | null>) {
  const t = c.quoteAsOfUtcSec;
  if (!c.symbol || !(c.strike > 0) || !Number.isFinite(c.strike) ||
      (t != null && (!utc(t) || t > chain.asOfUtcSec)) ||
      (c.contractMultiplier !== undefined && c.contractMultiplier !== chain.contractMultiplier) ||
      c.iv === null || !Number.isFinite(c.iv) || c.iv <= 0) return null;
  if (chain.market === 'AR') {
    if (chain.bymaRateShift !== undefined && (c.ivResolution?.modelStatus !== 'SOLVED_AMERICAN' ||
        c.ivResolution.impliedVol !== c.iv)) return null;
    if (c.source === 'MODEL' || (c.ivStatus && c.ivStatus !== 'SOLVED_AMERICAN') ||
        (c.exerciseStyle && c.exerciseStyle !== 'AMERICAN')) return null;
    return { style: 'AMERICAN', iv: c.iv };
  }
  const base = chain.usAsOfUtcSec;
  if (base === undefined || !utc(base) || base > chain.asOfUtcSec ||
      (base !== chain.asOfUtcSec && t == null) || (t != null && t > base)) return null;
  const row = rows.get(c.symbol);
  if (!row || row.expiryUtcSec !== c.expiryUtcSec || row.expirationDate !== c.expirationDate ||
      (row.quoteTimestampUtcSec ?? null) !== (t ?? null) ||
      row.strike !== c.strike || row.contractType !== c.contractType ||
      (row.exerciseStyleConflict && row.exerciseStyleConflict !== 'NONE') ||
      (row.exerciseStyle !== 'AMERICAN' && row.exerciseStyle !== 'EUROPEAN') ||
      (c.exerciseStyle && c.exerciseStyle !== row.exerciseStyle) ||
      (row.ivQualityStatus && row.ivQualityStatus !== `SOLVED_${row.exerciseStyle}`) ||
      (row.quoteTimestampUtcSec != null && (!utc(row.quoteTimestampUtcSec) ||
        row.quoteTimestampUtcSec > chain.asOfUtcSec))) return null;
  const iv = row.ivSource === 'OWN' ? row.ownIv : row.ivSource === 'PROVIDER' ? row.providerIv : null;
  return iv === c.iv ? { style: row.exerciseStyle, iv } : null;
}

// The BYMA IV diagnostic exposes the exact call upper bound (adjusted spot)
// and the positive side of S - K exp(-rEff T) at q=0. Require agreement across strikes.
function bymaBasis(expiry: Expiry, time: number, asOfUtcSec: number) {
  const eligible = (c: Contract) => c.quoteAsOfUtcSec == null ||
    (utc(c.quoteAsOfUtcSec) && c.quoteAsOfUtcSec <= asOfUtcSec);
  const spot = expiry.calls.filter(eligible).find(c => c.ivResolution?.bounds.upper != null)?.ivResolution?.bounds.upper;
  if (spot == null || !Number.isFinite(spot) || spot <= 0) return null;
  let discount: number | undefined;
  for (const contract of [...expiry.calls, ...expiry.puts]) {
    const evidence = contract.ivResolution;
    if (!evidence || !eligible(contract)) continue;
    const { upper, europeanFloor } = evidence.bounds;
    if (contract.expiryUtcSec !== expiry.expiryUtcSec || contract.expirationDate !== expiry.expirationDate ||
        (contract.contractType === 'call' && upper !== null && upper !== spot)) return null;
    if (europeanFloor === null || europeanFloor === 0) continue;
    const signed = contract.contractType === 'call' ? europeanFloor : -europeanFloor;
    const df = (spot - signed) / contract.strike;
    if (!Number.isFinite(df) || df <= 0 || (discount !== undefined && Math.abs(discount - df) > 1e-10)) return null;
    discount = df;
  }
  return discount === undefined ? null : { spot, rate: -Math.log(discount) / time };
}

/** Resolve all legs atomically. No re-use of a front smile for a calendar back leg. */
export function resolveWhatIfPricing(chain: Chain, orders: readonly WhatIfOrder[]) {
  const { asOfUtcSec, rate, dividendYield, contractMultiplier } = chain;
  let spot = chain.spot;
  if (chain.bymaRateShift !== undefined && (chain.market !== 'AR' || dividendYield !== 0 ||
      !Number.isFinite(chain.bymaRateShift))) return null;
  if (!orders.length || !utc(asOfUtcSec) || !Number.isFinite(spot) || spot <= 0 ||
      !Number.isFinite(rate) || !Number.isFinite(dividendYield) ||
      !Number.isFinite(contractMultiplier) || contractMultiplier <= 0) return null;
  const rows = new Map<string, UsRow | null>();
  for (const row of chain.usRows ?? []) rows.set(row.ticker, rows.has(row.ticker) ? null : row);
  const cash = chain.dividends ?? [];
  if (cash.some(d => !utc(d.publishedUtcSec) || d.publishedUtcSec > asOfUtcSec ||
      !utc(d.exUtcSec) || d.exUtcSec <= asOfUtcSec || !Number.isFinite(d.amount) || d.amount <= 0) ||
      new Set(cash.map(d => d.exUtcSec)).size !== cash.length) return null;

  const legs: WhatIfOptionLeg[] = [];
  const smiles = new Map<string, readonly Knot[]>();
  let horizonDte = Infinity;
  let style: string | undefined;
  let hasCash = false;
  for (const order of orders) {
    const { strike, contractType, quantity, entryPrice, expiryCode } = order;
    const matches = chain.expiries.filter(e => e.expiryCode === expiryCode);
    const expiry = matches[0];
    if (!expiryCode || matches.length !== 1 || !expiry || !utc(expiry.expiryUtcSec) ||
        expiry.expiryUtcSec <= asOfUtcSec || !Number.isFinite(quantity) || !quantity ||
        !Number.isFinite(entryPrice) || entryPrice < 0) return null;
    const seconds = expiry.expiryUtcSec - asOfUtcSec;
    horizonDte = Math.min(horizonDte, seconds / 86400);
    const timeToExpiry = seconds / SECONDS_PER_YEAR_365;
    let legRate = rate;
    if (chain.bymaRateShift !== undefined) {
      const basis = bymaBasis(expiry, timeToExpiry, asOfUtcSec);
      if (!basis || (legs.length && spot !== basis.spot)) return null;
      spot = basis.spot;
      legRate = basis.rate + chain.bymaRateShift;
    }
    const slice = contractType === 'call' ? expiry.calls : expiry.puts;
    const quotes = slice.filter(c => c.strike === strike);
    const c = quotes[0];
    if (!c || quotes.length !== 1 || c.expiryUtcSec !== expiry.expiryUtcSec ||
        c.expirationDate !== expiry.expirationDate || c.contractType !== contractType ||
        (order.symbol !== undefined && c.symbol !== order.symbol)) return null;
    if (order.symbol !== undefined && ![c.mark, c.last,
      c.bid != null && c.ask != null && c.bid > 0 && c.ask >= c.bid ? c.bid : null]
      .some(value => value != null && Number.isFinite(value) && value > 0)) return null;
    const quote = resolveQuote(c, chain, rows);
    if (!quote || (style && quote.style !== style)) return null;
    style = quote.style;

    const discreteDividends = cash.filter(d => d.exUtcSec <= expiry.expiryUtcSec)
      .map(d => ({ time: (d.exUtcSec - asOfUtcSec) / SECONDS_PER_YEAR_365, amount: d.amount }));
    if (discreteDividends.length) {
      // A native BYMA floor cannot separate an escrow adjustment from the discount factor.
      if (chain.bymaRateShift !== undefined || style !== 'AMERICAN' || dividendYield !== 0) return null;
      hasCash = true;
    }
    const id = String(legs.length);
    legs.push({ id, rate: legRate, strike, contractType, quantity, entryPrice, iv: quote.iv, timeToExpiry, discreteDividends });
    const knots: Knot[] = [];
    const strikes = new Set<number>();
    for (const peer of slice) {
      if (peer.expiryUtcSec !== expiry.expiryUtcSec || peer.expirationDate !== expiry.expirationDate ||
          peer.contractType !== contractType) continue;
      const point = resolveQuote(peer, chain, rows);
      if (point?.style !== style) continue;
      const delta = greeksBsm({ spot, strike: peer.strike, contractType, timeToExpiry,
        volatility: point.iv, rate: legRate, dividendYield }).delta;
      if (!Number.isFinite(delta) || Math.abs(delta) < 1e-12 ||
          Math.abs(delta) >= Math.exp(-dividendYield*timeToExpiry) - 1e-12) continue;
      knots.push({ delta, iv: point.iv });
      strikes.add(peer.strike);
    }
    knots.sort((a,b) => a.delta - b.delta);
    if (knots.length >= 2 && strikes.size === knots.length && strikes.has(strike) &&
        new Set(knots.map(k => k.delta)).size === knots.length) smiles.set(id, knots);
  }
  const model = style === 'AMERICAN' ? 'american' as const : 'european' as const;
  const modelLabel = model === 'european' ? 'BSM' : hasCash ? 'CRR · dividendos discretos' : 'BS2002';
  const smileIv = !hasCash && smiles.size === legs.length
    ? (delta: number, leg: WhatIfOptionLeg) => interpolate(smiles.get(leg.id ?? '') ?? [], delta)
    : undefined;
  return { spot, rate, dividendYield, contractMultiplier, legs, horizonDte, model, modelLabel, smileIv };
}
