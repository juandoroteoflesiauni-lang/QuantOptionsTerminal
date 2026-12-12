export type ChainBand = 1 | 1.5 | 2 | null;
export type ChainMode = 'completa' | 'griegas' | 'valortiempo' | 'liquidez';

/** A missing band cannot be substituted by a different expiry's interval. */
export function chainWindow<T extends { readonly row: { readonly strike: number } }>(
  rows: readonly T[], spot: number, sigma: number, band: ChainBand,
) {
  const priced = Number.isFinite(spot) && spot > 0;
  const canFilter = priced && Number.isFinite(sigma) && sigma > 0;
  const visible = band === null || !canFilter ? rows
    : rows.filter(item => Math.abs(item.row.strike - spot) <= band * sigma + 1e-9);
  let nearest = NaN;
  if (priced) {
    for (const { row: { strike } } of visible) {
      if (!Number.isFinite(strike) || strike <= 0) continue;
      if (!Number.isFinite(nearest) || Math.abs(strike - spot) < Math.abs(nearest - spot)) nearest = strike;
    }
  }
  return { visible, nearest, canFilter };
}

export function chainSideMeasures(type: 'Call' | 'Put', spot: number, strike: number, lots: number, oi: number) {
  const valid = Number.isFinite(spot) && spot > 0 && Number.isFinite(strike) && strike > 0;
  return {
    intrinsic: valid ? Math.max(0, type === 'Call' ? spot - strike : strike - spot) : NaN,
    rotation: Number.isFinite(oi) && oi > 0 && Number.isFinite(lots) && lots >= 0 ? lots / oi * 100 : NaN,
  };
}

/** Use the same valuation spot as the ATM marker, even if the chain arrived earlier. */
export function percentOfSpot(value: number, spot: number): number {
  return Number.isFinite(value) && Number.isFinite(spot) && spot > 0 ? value / spot * 100 : NaN;
}
