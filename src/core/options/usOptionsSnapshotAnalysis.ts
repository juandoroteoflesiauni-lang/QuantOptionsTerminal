import { resolveUsExchangeCalendarDay } from '../usHistorical.js';
import { getMarketParts, MAX_TIME_SECONDS } from '../sessions.js';
import type { RawExpiryInputBundle } from './usOptionsIntelligenceExportTypes.js';
import { isValidButterflyStrikes } from './verticalSpreads.js';
import { computeMaxPainStrike } from './exposure.js';
import { computeForwardIvTermStructure } from './volSurface.js';
import type { ExportFlowSummaryBlock, ExportStrikeFlowRow, ExportExpiryVolatilityBlock,
  UnifiedContractCalcResult, SnapshotDraft } from './usOptionsIntelligenceExportTypes.js';

export function ratio(n: number, d: number): number {
  return Number.isFinite(n) && Number.isFinite(d) && d !== 0 ? n / d : Number.NaN;
}

// Missing observations invalidate the corresponding total, even when other dates are known.
export function aggregateSelected(blocks: readonly ExportFlowSummaryBlock[], spot: number) {
  const grouped = new Map<number, ExportStrikeFlowRow[]>();
  const complete = blocks.length > 0 && blocks.every(b => b.allStrikes.length > 0);
  for (const b of blocks) {
    for (const row of b.allStrikes) {
      const group = grouped.get(row.strike) ?? [];
      group.push(row);
      grouped.set(row.strike, group);
    }
  }
  const strikes = [...grouped].sort(([a], [b]) => a - b).map(([strike, rows]) => {
    const sum = (key: 'callOi' | 'putOi' | 'callVolume' | 'putVolume' | 'callGex' | 'putGex' | 'netGex' | 'vex' | 'cex') =>
      rows.reduce((acc, row) => acc + row[key], 0);
    return { strike, callOi: sum('callOi'), putOi: sum('putOi'), callVolume: sum('callVolume'),
      putVolume: sum('putVolume'), callGex: sum('callGex'), putGex: sum('putGex'),
      netGex: sum('netGex'), vex: sum('vex'), cex: sum('cex') };
  });
  const total = (key: 'callOi' | 'putOi' | 'callVolume' | 'putVolume' | 'callGex' | 'putGex') =>
    complete ? strikes.reduce((acc, row) => acc + row[key], 0) : Number.NaN;
  const net = (key: 'netGex' | 'netDex' | 'netVex' | 'netCex') =>
    blocks.length ? blocks.reduce((acc, row) => acc + row[key], 0) : Number.NaN;
  const wall = (side: 'call' | 'put') => {
    const g = side === 'call' ? 'callGex' : 'putGex';
    const oi = side === 'call' ? 'callOi' : 'putOi';
    if (!(spot > 0) || !Number.isFinite(total(g)) || !Number.isFinite(total(oi))) return Number.NaN;
    return strikes.filter(r => r[oi] > 0 && Math.abs(r[g]) > 0).sort((a, b) =>
      Math.abs(b[g]) - Math.abs(a[g]) || Math.abs(a.strike - spot) - Math.abs(b.strike - spot)
      || a.strike - b.strike)[0]?.strike ?? Number.NaN;
  };
  const callOi = total('callOi'), putOi = total('putOi');
  const callVolume = total('callVolume'), putVolume = total('putVolume');
  const maxPain = Number.isFinite(callOi + putOi) ? computeMaxPainStrike(strikes.flatMap(row => [
    { strike: row.strike, contractType: 'call' as const, openInterest: row.callOi },
    { strike: row.strike, contractType: 'put' as const, openInterest: row.putOi },
  ])) : Number.NaN;
  return { strikes, netGex: net('netGex'), netDex: net('netDex'), netVex: net('netVex'), netCex: net('netCex'),
    callGex: total('callGex'), putGex: total('putGex'), callOi, putOi, callVolume, putVolume,
    pcOi: ratio(putOi, callOi), pcVolume: ratio(putVolume, callVolume),
    callWall: wall('call'), putWall: wall('put'), maxPain };
}

type CalendarPoint = Pick<ExportExpiryVolatilityBlock, 'timeYears' | 'expirationDate' | 'ivAtmPct' | 'atmTheta'>;
export function calendarPairs(vols: readonly CalendarPoint[]) {
  const sorted = [...vols].sort((a, b) => a.timeYears - b.timeYears);
  return sorted.flatMap((near, index) => sorted.slice(index + 1).map(far => {
    const segment = computeForwardIvTermStructure([near, far].map(v => ({
      timeToExpiry: v.timeYears, atmIv: v.ivAtmPct / 100,
    })))[0];
    const netTheta = far.atmTheta - near.atmTheta;
    return { near: near.expirationDate, far: far.expirationDate,
      ivSpread: far.ivAtmPct - near.ivAtmPct, forwardPct: (segment?.forwardIv ?? Number.NaN) * 100,
      status: segment?.status ?? 'N/D', netTheta, thetaRatio: ratio(netTheta, Math.abs(near.atmTheta)) };
  }));
}

export function wingIv(rows: readonly UnifiedContractCalcResult[], spot: number, delta: number): number {
  if (!Number.isFinite(spot) || spot <= 0) return Number.NaN;
  const nodes = rows.filter(r => (r.contractType === 'put' ? r.strike < spot : r.strike > spot)
    && Number.isFinite(r.delta) && r.ivPct > 0).sort((a,b) => Math.abs(a.delta) - Math.abs(b.delta));
  const i = nodes.findIndex(r => Math.abs(r.delta) >= delta);
  const hi = nodes[i], lo = nodes[i - 1];
  if (!hi) return Number.NaN;
  if (Math.abs(hi.delta) === delta) return hi.ivPct;
  if (!lo) return Number.NaN;
  return lo.ivPct + (hi.ivPct - lo.ivPct) * (delta - Math.abs(lo.delta)) / (Math.abs(hi.delta) - Math.abs(lo.delta));
}

export function draftCash(draft: SnapshotDraft, conservative: boolean): number {
  return draft.legs.reduce((cash, leg) => {
    if (!(leg.bid > 0 && leg.ask >= leg.bid && leg.multiplier > 0)) return Number.NaN;
    const price = conservative ? (leg.quantity > 0 ? leg.ask : leg.bid) : (leg.bid + leg.ask) / 2;
    return cash - price * leg.quantity * leg.multiplier;
  }, 0);
}

export function forecastScale(variance: number | null, sessions: number): number {
  return variance !== null && variance >= 0 && Number.isFinite(variance)
    ? Math.sqrt(variance * sessions) * 100 : Number.NaN;
}

// Symmetric long butterflies: both wings bought, two bodies sold.
export function butterflies(rows: readonly UnifiedContractCalcResult[], min: number, max: number) {
  const liquid = rows.filter(r => r.validBook && r.sharesPerContractKnown).sort((a,b) => a.strike-b.strike);
  const key = (strike:number, lot:number) => `${String(Math.round(strike*1e6))}/${String(lot)}`;
  const index = new Map(liquid.map(r => [key(r.strike,r.sharesPerContract), r]));
  const out = [];
  for (const [i,body] of liquid.entries()) {
    for (let j = i-1; j >= 0; j--) {
      const low = liquid[j];
      if (!low) continue;
      const width = body.strike - low.strike;
      if (width > max) break;
      if (width < min) continue;
      const high = index.get(key(body.strike+width,body.sharesPerContract));
      const lot = body.sharesPerContract;
      if (!high || low.sharesPerContract !== lot || high.sharesPerContract !== lot ||
        !isValidButterflyStrikes(low.strike, body.strike, high.strike)) continue;
      const debit = low.ask + high.ask - 2 * body.bid;
      if (!(debit > 0 && debit < width)) continue;
      out.push({ type: body.contractType, low: low.strike, body: body.strike, high: high.strike, lot,
        mid: (low.mid + high.mid - 2 * body.mid) * lot, loss: debit * lot,
        gain: (width - debit) * lot, lower: low.strike + debit, upper: high.strike - debit });
    }
  }
  return out.sort((a,b) => b.gain / b.loss - a.gain / a.loss);
}

export function remainingSessions(asOf: number, expiry: number): number {
  if (!Number.isInteger(asOf) || !Number.isInteger(expiry) || asOf <= 0 || expiry > MAX_TIME_SECONDS || expiry <= asOf) return Number.NaN;
  const start = getMarketParts(asOf, 'EQUITY').dateKey;
  let count = 0;
  for (let time = expiry; time > asOf; time -= 86400) {
    const key = getMarketParts(time, 'EQUITY').dateKey;
    if (key === start) break;
    const day = resolveUsExchangeCalendarDay(key);
    if (!day.isVerifiedCoverage) return Number.NaN;
    if (day.isTradingDay) count++;
  }
  return count;
}

// Use the same signed dealer units as exposure.ts without repricing observed greeks.
export function contractExposure(rows: RawExpiryInputBundle['contracts'], spot: number) {
  const groups = new Map<number, {strike:number; callOi:number; putOi:number; callVolume:number;
    putVolume:number; callGex:number; putGex:number; netGex:number; netDex:number; vex:number; cex:number}>();
  for (const r of rows) {
    const row = groups.get(r.strike) ?? { strike:r.strike, callOi:0, putOi:0, callVolume:0, putVolume:0,
      callGex:0, putGex:0, netGex:0, netDex:0, vex:0, cex:0 };
    const call = r.contractType === 'call';
    const oi = r.openInterest !== null && r.openInterest >= 0 ? r.openInterest : Number.NaN;
    const mult = r.sharesPerContract;
    const size = oi === 0 ? 0 : mult && mult > 0 && spot > 0 ? (call ? 1 : -1)*oi*mult*spot : Number.NaN;
    const scaled = (greek: number | null) => size === 0 ? 0 : size * (greek ?? Number.NaN);
    const gamma = size === 0 ? 0 : scaled(r.gamma)*spot/100;
    row[call ? 'callOi' : 'putOi'] += oi;
    row[call ? 'callVolume' : 'putVolume'] += r.volume !== null && r.volume >= 0 ? r.volume : Number.NaN;
    row[call ? 'callGex' : 'putGex'] += gamma;
    row.netGex += gamma;
    row.netDex += scaled(r.delta);
    row.vex += scaled(r.vanna)/100;
    row.cex += scaled(r.charm)/365;
    groups.set(r.strike,row);
  }
  const byStrike = [...groups.values()];
  const sum = (key: 'netGex'|'netDex'|'vex'|'cex'|'callGex'|'putGex') =>
    byStrike.length ? byStrike.reduce((acc,row) => acc+row[key],0) : Number.NaN;
  const wall = (k: 'callGex'|'putGex') => Number.isFinite(sum(k)) ?
    byStrike.filter(r => Math.abs(r[k])>0).sort((a,b) => Math.abs(b[k])-Math.abs(a[k]) ||
      Math.abs(a.strike-spot)-Math.abs(b.strike-spot) || a.strike-b.strike)[0]?.strike ?? Number.NaN : Number.NaN;
  return {byStrike, netGex:sum('netGex'), netDex:sum('netDex'), netVex:sum('vex'), netCex:sum('cex'),
    callGex:sum('callGex'), putGex:sum('putGex'), callWallStrike:wall('callGex'), putWallStrike:wall('putGex'),
    gammaFlipSpot:null, gammaFlipStatus:'indeterminate'};
}
