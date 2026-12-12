import type { UsStrikeExposureDto } from '../../data/liveTypes.js';
import type { OptionChainRow } from '../../data/marketData.js';

export type FlowChainRow = Readonly<Pick<OptionChainRow,
  'strike' | 'callVolumeLots' | 'putVolumeLots' | 'callOpenInterest' | 'putOpenInterest' |
  'callLast' | 'putLast' | 'callBid' | 'putBid' | 'callAsk' | 'putAsk' | 'callDelta' | 'putDelta'
>>;

export interface FlowStrike {
  readonly kind: 'strike';
  readonly strike: number;
  readonly isAtm: boolean;
  readonly callVolume: number;
  readonly putVolume: number;
  readonly callOi: number;
  readonly putOi: number;
  /** Gross reference premium in the underlying currency, not millions. */
  readonly callPremium: number;
  readonly putPremium: number;
  readonly gex: number;
  readonly vex: number;
  readonly cex: number;
  readonly callGex: number;
  readonly putGex: number;
}

export type FlowEntry = FlowStrike | { readonly kind: 'spot' | 'flip'; readonly price: number };

export interface FlowDistribution {
  readonly entries: readonly FlowEntry[];
  readonly totalCallLots: number;
  readonly totalPutLots: number;
  readonly totalLots: number;
  readonly totalCallOi: number;
  readonly totalPutOi: number;
  readonly totalOi: number;
  readonly totalPremium: number;
  readonly callSharePct: number;
  readonly putCallRatio: number;
  readonly netDeltaEqShares: number;
  readonly dominantDirection: string;
  readonly peakVolumeStrike: number;
  readonly peakOiStrike: number;
  readonly max: Readonly<Record<'volume' | 'oi' | 'premium' | 'gex' | 'vex' | 'cex', number>>;
  readonly partial: Readonly<Record<'volume' | 'oi' | 'premium' | 'delta', boolean>>;
}

function observed(value: number | undefined | null): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;
}

function count(value: number): number {
  return value >= 0 ? observed(value) : Number.NaN;
}

// The chain adapter already resolves last trade or mark. A crossed book has no usable midpoint.
function reference(last: number, bid: number, ask: number): number {
  if (Number.isFinite(last) && last > 0) return last;
  const hasBid = Number.isFinite(bid) && bid > 0;
  const hasAsk = Number.isFinite(ask) && ask > 0;
  if (hasBid && hasAsk) return bid <= ask ? (bid + ask) / 2 : Number.NaN;
  return hasBid ? bid : hasAsk ? ask : Number.NaN;
}

// A reported zero trade count contributes exactly zero, even without a quote or delta.
function weighted(lots: number, multiplier: number, value: number): number {
  if (lots === 0) return 0;
  if (!Number.isFinite(multiplier) || multiplier <= 0) return Number.NaN;
  return observed(lots * multiplier * value);
}

/** Preserve the observed subtotal independently of completeness. No observations means NaN. */
function stats(values: readonly number[]) {
  let n = 0;
  let sum = 0;
  let max = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    n += 1;
    sum += value;
    max = Math.max(max, Math.abs(value));
  }
  return {
    sum: n ? observed(sum) : Number.NaN,
    max: n ? max : Number.NaN,
    partial: n > 0 && n < values.length,
  };
}

/** A peak is identifiable only with complete sides, a positive value and no tie. */
function peak(rows: readonly FlowStrike[], metric: 'volume' | 'oi'): number {
  let highest = 0;
  let strike = Number.NaN;
  for (const row of rows) {
    const amount = metric === 'volume' ? row.callVolume + row.putVolume : row.callOi + row.putOi;
    if (!Number.isFinite(amount)) return Number.NaN;
    if (amount > highest) {
      highest = amount;
      strike = row.strike;
    } else if (amount === highest) {
      strike = Number.NaN;
    }
  }
  return strike;
}

/**
 * One expiry for volume and OI. Label a global exposure overlay separately and only match exact strikes.
 * The spot and flip are price markers, not synthetic option strikes.
 */
export function buildFlowDistribution(
  rows: readonly FlowChainRow[],
  exposures: readonly UsStrikeExposureDto[],
  spot: number,
  zeroGamma: number,
  multiplier: number,
): FlowDistribution {
  const chain = rows.filter(r => Number.isFinite(r.strike) && r.strike > 0).sort((a, b) => a.strike - b.strike);
  const byStrike = new Map(exposures.map(exposure => [exposure.strike, exposure]));
  let atm = Number.NaN;
  if (Number.isFinite(spot) && spot > 0) {
    for (const { strike } of chain) {
      if (!Number.isFinite(atm) || Math.abs(strike - spot) < Math.abs(atm - spot)) atm = strike;
    }
  }
  const deltas: number[] = [];
  const strikes = chain.map((row): FlowStrike => {
    const exposure = byStrike.get(row.strike);
    const callVolume = count(row.callVolumeLots);
    const putVolume = count(row.putVolumeLots);
    deltas.push(weighted(callVolume, multiplier, row.callDelta), weighted(putVolume, multiplier, row.putDelta));
    return {
      kind: 'strike',
      strike: row.strike,
      isAtm: row.strike === atm,
      callVolume,
      putVolume,
      callOi: count(row.callOpenInterest),
      putOi: count(row.putOpenInterest),
      callPremium: weighted(callVolume, multiplier, reference(row.callLast, row.callBid, row.callAsk)),
      putPremium: weighted(putVolume, multiplier, reference(row.putLast, row.putBid, row.putAsk)),
      callGex: observed(exposure?.callGex),
      putGex: observed(exposure?.putGex),
      gex: observed(exposure?.netGex),
      vex: observed(exposure?.vex ?? exposure?.netVannaExposure),
      cex: observed(exposure?.cex ?? exposure?.netCharmExposure),
    };
  });

  const entries: FlowEntry[] = [...strikes];
  if (strikes.length) {
    const markers = [{ kind: 'spot', price: spot }, { kind: 'flip', price: zeroGamma }] as const;
    for (const marker of markers) {
      if (!Number.isFinite(marker.price) || marker.price <= 0) continue;
      const index = entries.findIndex(entry =>
        entry.kind === 'strike' ? entry.strike >= marker.price : entry.price > marker.price);
      entries.splice(index < 0 ? entries.length : index, 0, marker);
    }
  }

  const totalCallLots = stats(strikes.map(row => row.callVolume)).sum;
  const totalPutLots = stats(strikes.map(row => row.putVolume)).sum;
  const volume = stats(strikes.flatMap(row => [row.callVolume, row.putVolume]));
  const oi = stats(strikes.flatMap(row => [row.callOi, row.putOi]));
  const premium = stats(strikes.flatMap(row => [row.callPremium, row.putPremium]));
  const delta = stats(deltas);
  const canCompare = !volume.partial && Number.isFinite(volume.sum) && volume.sum > 0;
  const dominantDirection = volume.partial || !Number.isFinite(volume.sum) ? '—'
    : volume.sum === 0 ? 'Sin volumen reportado'
    : totalCallLots * 100 > totalPutLots * 115 ? 'Mayor volumen en Calls'
    : totalPutLots * 100 > totalCallLots * 115 ? 'Mayor volumen en Puts'
    : 'Volumen equilibrado Calls / Puts';

  return {
    entries,
    totalCallLots,
    totalPutLots,
    totalLots: volume.sum,
    totalCallOi: stats(strikes.map(row => row.callOi)).sum,
    totalPutOi: stats(strikes.map(row => row.putOi)).sum,
    totalOi: oi.sum,
    totalPremium: premium.sum,
    callSharePct: canCompare ? totalCallLots / volume.sum * 100 : Number.NaN,
    putCallRatio: canCompare && totalCallLots > 0 ? totalPutLots / totalCallLots : Number.NaN,
    netDeltaEqShares: delta.sum,
    dominantDirection,
    peakVolumeStrike: peak(strikes, 'volume'),
    peakOiStrike: peak(strikes, 'oi'),
    max: {
      volume: volume.max, oi: oi.max, premium: premium.max,
      gex: stats(strikes.map(row => row.gex)).max,
      vex: stats(strikes.map(row => row.vex)).max,
      cex: stats(strikes.map(row => row.cex)).max,
    },
    partial: { volume: volume.partial, oi: oi.partial, premium: premium.partial, delta: delta.partial },
  };
}
