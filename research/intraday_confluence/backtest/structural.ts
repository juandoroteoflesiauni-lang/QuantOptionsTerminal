import type { Bar } from '../../../src/core/types.js';
import { createInitialAvwapState, updateAvwap } from '../../../src/core/avwap.js';
import { createInitialSessionVwapState, updateSessionVwap } from '../../../src/core/sessionVwap.js';
import { computeWilderAtrSeries } from '../../../src/core/microstructure/mtfStructure.js';
import { computeSessionKeyLevels, projectSessionKeyLevels, updateSessionKeyLevels } from '../../../src/core/sessionKeyLevels.js';
import type { UsSession } from '../../../src/core/usHistorical.js';
import { usHistoricalSession } from '../../../src/core/usHistorical.js';

export interface StructuralInput {
  readonly symbol: 'SPY' | 'QQQ';
  readonly bars: readonly Bar[];
  readonly previousBars: readonly Bar[];
  readonly otherBars: readonly Bar[];
  readonly clusterWidthSigma: number;
  readonly approachWidthSigma: number;
}

type Zone = {
  readonly id: string;
  readonly low: number;
  readonly high: number;
  readonly createdAt: number;
  readonly versionTime: number;
};

export interface Approach {
  readonly decisionId: string;
  readonly symbol: StructuralInput['symbol'];
  readonly tradeDate: string;
  readonly decisionTime: number;
  readonly sessionClose: number;
  readonly zone: Zone;
  readonly side: -1 | 1;
  readonly entry: number;
  readonly volatility: number;
  readonly features: Readonly<Record<string, number>>;
  readonly setupType: 'ARRIVAL_FROM_ABOVE' | 'ARRIVAL_FROM_BELOW';
}

const LENGTH = 14;
const VWAP_OPTIONS = { market: 'EQUITY', barSeconds: 60 } as const;

function levelsFromOtherSession(bars: readonly Bar[]): {
  readonly highAnchor: readonly Bar[];
  readonly lowAnchor: readonly Bar[];
} {
  if (bars.length === 0) return { highAnchor: [], lowAnchor: [] };
  let high = 0;
  let low = 0;
  for (const [i, bar] of bars.entries()) {
    if (bar.high > (bars[high]?.high ?? -Infinity)) high = i;
    if (bar.low < (bars[low]?.low ?? Infinity)) low = i;
  }
  return { highAnchor: bars.slice(high), lowAnchor: bars.slice(low) };
}

function priceLevels(session: UsSession, marketBars: readonly Bar[]): readonly Bar[] {
  return marketBars.filter((bar) => bar.time >= session.open && bar.time + 60 <= session.close);
}

function cluster(levels: readonly (readonly [string, number])[], epsilon: number): Array<{
  id: string; low: number; high: number;
}> {
  const sorted = levels.filter((level) => Number.isFinite(level[1])).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const groups: { names: string[]; low: number; high: number }[] = [];
  for (const [name, value] of sorted) {
    const group = groups.at(-1);
    if (group !== undefined && value - group.high <= epsilon) {
      group.names.push(name);
      group.high = value;
    } else {
      groups.push({ names: [name], low: value, high: value });
    }
  }
  return groups.map((group) => ({ id: group.names.sort().join('+'), low: group.low, high: group.high }));
}

function distance(price: number, zone: Pick<Zone, 'low' | 'high'>): number {
  return Math.max(zone.low - price, price - zone.high, 0);
}

function returnOver(closes: ReadonlyMap<number, number>, minute: number, window: number): number {
  const last = closes.get(minute);
  const first = closes.get(minute - 60 * window);
  return first === undefined || last === undefined ? Number.NaN : Math.log(last / first);
}

/** Emits one approach per entry into a zone's volatility-scaled neighborhood. */
export function replayStructuralSession(input: StructuralInput): readonly Approach[] {
  const first = input.bars[0];
  if (first === undefined) return [];
  const session = usHistoricalSession(first.time);
  if (session === null) return [];

  const previousFirst = input.previousBars[0];
  const previousSession = previousFirst === undefined ? null : usHistoricalSession(previousFirst.time);
  const previousRth = previousSession === null ? [] : priceLevels(previousSession, input.previousBars);
  const previousComplete = previousSession !== null &&
    previousRth.length === (previousSession.close - previousSession.open) / 60 &&
    previousRth.every((bar, index) => bar.time === previousSession.open + 60 * index);
  const anchors = levelsFromOtherSession(previousComplete ? previousRth : []);
  let avwapHigh = anchors.highAnchor.reduce((state, bar) => updateAvwap(state, bar).state, createInitialAvwapState());
  let avwapLow = anchors.lowAnchor.reduce((state, bar) => updateAvwap(state, bar).state, createInitialAvwapState());
  let avwapOpen = createInitialAvwapState();
  let vwap = createInitialSessionVwapState();
  let keyLevels = computeSessionKeyLevels({
    symbol: input.symbol, market: 'US', evalTimeSec: session.extendedOpen,
    observations: previousRth.map((bar) => ({ bar, endExclusive: bar.time + 60 })),
  });

  const results: Approach[] = [];
  const barBuffer: Bar[] = [];
  const returns: number[] = [];
  const ownCloses = new Map<number, number>();
  const otherCloses = new Map(input.otherBars.map((bar) => [bar.time, bar.close] as const));
  const active = new Map<string, Zone>();
  let near = new Set<string>();
  let atr = Number.NaN;
  let last: Bar | undefined;
  let previousTime = -Infinity;
  let positiveCusum = 0;
  let negativeCusum = 0;
  let observedPremarketHigh = -Infinity;
  let observedPremarketLow = Infinity;

  for (const bar of input.bars) {
    if (bar.time <= previousTime) throw new Error('Structural input must be strictly chronological and deduplicated.');
    previousTime = bar.time;
    const t = bar.time + 60;
    if (bar.time >= session.extendedOpen && t <= session.open) {
      observedPremarketHigh = Math.max(observedPremarketHigh, bar.high);
      observedPremarketLow = Math.min(observedPremarketLow, bar.low);
    }
    keyLevels = updateSessionKeyLevels(keyLevels, { bar, endExclusive: t, observedAt: t }, true);
    if (bar.time < session.open || t > session.close) continue;

    const vwapStep = updateSessionVwap(vwap, bar, VWAP_OPTIONS);
    const openStep = updateAvwap(avwapOpen, bar);
    const highStep = updateAvwap(avwapHigh, bar);
    const lowStep = updateAvwap(avwapLow, bar);
    vwap = vwapStep.state;
    avwapOpen = openStep.state;
    avwapHigh = highStep.state;
    avwapLow = lowStep.state;

    const prior = last;
    const contiguous = prior !== undefined && prior.time + 60 === bar.time;
    last = bar;
    ownCloses.set(bar.time, bar.close);
    ownCloses.delete(bar.time - 6 * 60);
    if (!contiguous || prior === undefined) {
      returns.length = 0;
      barBuffer.length = 0;
      atr = Number.NaN;
      active.clear();
      near.clear();
      positiveCusum = 0;
      negativeCusum = 0;
    } else {
      const change = Math.log(bar.close / prior.close);
      if (returns.length === 5) {
        const priorNorm = Math.sqrt(returns.reduce((sum, value) => sum + value * value, 0) / 5);
        if (priorNorm > 0) {
          positiveCusum = Math.max(0, positiveCusum + change / priorNorm - 0.5);
          negativeCusum = Math.max(0, negativeCusum - change / priorNorm - 0.5);
        }
        returns.shift();
      }
      returns.push(change);
      if (Number.isFinite(atr)) {
        const range = Math.max(bar.high - bar.low, Math.abs(bar.high - prior.close), Math.abs(bar.low - prior.close));
        atr += (range - atr) / LENGTH;
      }
    }

    if (!Number.isFinite(atr)) {
      barBuffer.push(bar);
      if (barBuffer.length === LENGTH + 1) {
        atr = computeWilderAtrSeries(barBuffer, LENGTH).at(-1) ?? Number.NaN;
        barBuffer.shift();
      }
    }

    if (returns.length !== 5 || !Number.isFinite(atr) || atr <= 0 || prior === undefined) continue;
    const volatility = Math.sqrt(returns.reduce((sum, value) => sum + value * value, 0));
    if (!(volatility > 0)) continue;
    const scale = bar.close * volatility;
    const vwapLevel = vwapStep.point?.vwap ?? Number.NaN;
    const openLevel = openStep.point?.vwap ?? Number.NaN;
    const levels: [string, number][] = [['VWAP', vwapLevel], ['AVWAP_OPEN', openLevel]];
    if (previousComplete) {
      levels.push(['AVWAP_PDH', highStep.point?.vwap ?? Number.NaN], ['AVWAP_PDL', lowStep.point?.vwap ?? Number.NaN]);
    }
    for (const level of projectSessionKeyLevels(keyLevels, 5)) {
      if (level.status === 'DEFINITIVE') levels.push([level.id.startsWith('OR') ? level.id + '5' : level.id, level.value]);
    }
    for (const level of projectSessionKeyLevels(keyLevels, 15)) {
      if (level.status === 'DEFINITIVE' && level.id.startsWith('OR')) levels.push([level.id + '15', level.value]);
    }
    if (Number.isFinite(observedPremarketHigh)) {
      if (!levels.some(([name]) => name === 'PMH')) levels.push(['OBSERVED_PMH', observedPremarketHigh]);
      if (!levels.some(([name]) => name === 'PML')) levels.push(['OBSERVED_PML', observedPremarketLow]);
    }

    const nextNear = new Set<string>();
    const nearest = cluster(levels, input.clusterWidthSigma * scale)
      .filter((zone) => distance(bar.close, zone) <= 1.5 * atr)
      .sort((a, b) => distance(bar.close, a) - distance(bar.close, b) || a.id.localeCompare(b.id))
      .slice(0, 5);
    const nextActive = new Map<string, Zone>();
    const reach = input.approachWidthSigma * scale;
    for (const level of nearest) {
      const older = active.get(level.id);
      const version = older?.low === level.low && older.high === level.high ? older : {
        ...level, createdAt: older?.createdAt ?? t, versionTime: t,
      };
      nextActive.set(level.id, version);
      if (distance(bar.close, version) > reach) continue;
      nextNear.add(level.id);
      if (near.has(level.id) || distance(prior.close, version) <= reach) continue;

      const side = prior.close > version.high ? 1 : -1;
      const own1 = returnOver(ownCloses, bar.time, 1);
      const own5 = returnOver(ownCloses, bar.time, 5);
      const other1 = returnOver(otherCloses, bar.time, 1);
      const other5 = returnOver(otherCloses, bar.time, 5);
      const zoneMid = (version.low + version.high) / 2;
      const identify = [input.symbol, session.dateKey, t, level.id].join(':');
      results.push({
        decisionId: identify, symbol: input.symbol, tradeDate: session.dateKey,
        decisionTime: t, sessionClose: session.close, zone: version, side,
        entry: bar.close, volatility,
        features: {
          vwap_distance: (bar.close - vwapLevel) / scale,
          avwap_distance: (bar.close - openLevel) / scale,
          zone_distance: (bar.close - zoneMid) / scale,
          zone_width: (version.high - version.low) / scale,
          zone_level_count: version.id.split('+').length,
          atr_ratio: atr / bar.close,
          realized_volatility: volatility,
          approach_side: side,
          cusum: positiveCusum - negativeCusum,
          sign_alignment_1m: Math.sign(own1) * Math.sign(other1),
          sign_alignment_5m: Math.sign(own5) * Math.sign(other5),
          qqq_minus_spy_5m: input.symbol === 'QQQ' ? own5 - other5 : other5 - own5,
        },
        setupType: side === 1 ? 'ARRIVAL_FROM_ABOVE' : 'ARRIVAL_FROM_BELOW',
      });
    }
    active.clear();
    for (const [key, value] of nextActive) active.set(key, value);
    near = nextNear;
  }

  return results;
}
