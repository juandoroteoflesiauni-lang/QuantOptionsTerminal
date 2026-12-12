import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rankCreditStructures } from '../src/core/terminal/structureOptimizer.js';
import {
  compareSpreads, creditRow, debitRow, rankSpreads, spreadChart, toggleSpreadPin,
  type SpreadCellMetric, type SpreadRow, type SpreadSort,
} from '../web/src/components/options/spreadComparison.js';

type Expected = {
  id: string; label: string; premium: number; risk: number; gain: number; ev: number | null;
  breakevens: number[]; probPct: number; bidAskPct: number; quantities: number[]; rewardRisk: number;
};
const file = readFileSync('fixtures/spread_comparison.json');
const oracle = JSON.parse(file.toString('utf8')) as {
  asymmetry: { put: number; call: number; credit: number; roots: number[]; lognormal: number; uniform: number }[];
  rows: Record<string, Expected>;
  netCredits: Record<string, number>;
  ranking: Record<SpreadSort, string>;
  pins: [string, string, string][];
  comparisons: [string, string, string][];
  charts: { symbols: string; lot: number; spot: number; prices: number[]; payouts: number[][]; low: number; high: number }[];
};

const bull: SpreadCellMetric = Object.freeze({
  side: 'CALL', longPrice: 8.75, shortPrice: 3.25, longStrike: 95, shortStrike: 105,
  widthBases: 2, widthArs: 10, debit: 5.5, maxProfit: 4.5, ratio: 4.5 / 5.5,
  breakeven: 100.5, beDistPct: NaN, probBePct: 48.2, edgePct: -6.8, usesEodRef: false,
  bidAskPctOfMid: 4, liquiditySemaphore: 'GREEN', eligibleForAutoRanking: true,
});
const bear: SpreadCellMetric = Object.freeze({
  ...bull, side: 'PUT', longPrice: 7.25, shortPrice: 4.75, longStrike: 105, shortStrike: 100,
  widthBases: 1, widthArs: 5, debit: 2.5, maxProfit: 2.5, ratio: 1,
  breakeven: 102.5, probBePct: 47, edgePct: -3, bidAskPctOfMid: 3.4,
});

// Build actual candidate shapes with the existing credit engine. Use controlled
// POP, EV and spread readings to force ties and a genuine zero value.
const bookInputs = {
  spot: 101.125, daysToExpiry: 22, rate: .05, atmIv: .25, lotSize: 100,
  contracts: [
    { strike: 85, contractType: 'put', bid: .70, ask: .75 },
    { strike: 90, contractType: 'put', bid: 1.45, ask: 1.5 },
    { strike: 95, contractType: 'put', bid: 2.75, ask: 2.8 },
    { strike: 105, contractType: 'call', bid: 6.50, ask: 6.6 },
    { strike: 110, contractType: 'call', bid: 5.25, ask: 5.5 },
    { strike: 120, contractType: 'call', bid: 1.2, ask: 1.25 },
  ],
} as const;
// The decimal payoff oracle isolates gross leg payoffs. Supply the quoted flat
// IV on each leg and specify zero commissions for this comparison only.
const ranking = rankCreditStructures({
  ...bookInputs, feeRate: 0, contracts: bookInputs.contracts.map(c => ({ ...c, iv: .25 })),
});
function candidate(id: string, pop: number, ev: number, spread: number) {
  const original = ranking.allCandidates.find(item => item.id === id);
  if (!original) throw new Error('No credit candidate ' + id);
  return Object.freeze({ ...original, pop, expectedValuePerShare: ev, expectedValueContract: 100 * ev, bidAskPctOfMid: spread });
}
const put = candidate('BULL_PUT_90_95', .75, -.035, 5);
const call = candidate('BEAR_CALL_110_120', .81, .2475, 3);
const condor = candidate('IRON_CONDOR_85_95_105_110', .725, 0, 3);

function makeRows(lot: number): ReadonlyMap<string, SpreadRow> {
  return new Map([
    ['A', debitRow(bull, lot)], ['B', debitRow(bear, lot)],
    ['C', creditRow(put, lot)], ['D', creditRow(call, lot)], ['E', creditRow(condor, lot)],
  ]);
}
const bySymbol = makeRows(100);
const all = Object.freeze([...bySymbol.values()].map(row => Object.freeze(row)));
const ids = (symbols: string) => Array.from(symbols, key => bySymbol.get(key)?.id ?? key);

describe('Spreads · comparación y resultados al vencimiento', () => {
  it('keeps the original no-IV book out of automatic ranking and charges US fees', () => {
    const missing = rankCreditStructures(bookInputs);
    expect(missing.allCandidates.length).toBeGreaterThan(0);
    expect(missing.allCandidates.every(c => !c.eligibleForAutoRanking)).toBe(true);
    expect(missing.bestIronCondor).toBeNull();
    const net = rankCreditStructures({
      ...bookInputs, contracts: bookInputs.contracts.map(c => ({ ...c, iv: .25 })),
    });
    for (const [id, expected] of Object.entries(oracle.netCredits)) {
      const row = net.allCandidates.find(c => c.id === id);
      expect(Math.abs((row?.netCreditPerShare ?? Number.NaN) - expected)).toBeLessThanOrEqual(1e-9);
      expect(row?.eligibleForAutoRanking).toBe(true);
    }
  });

  it('reproduces the independent decimal oracle byte for byte', () => {
    expect(execFileSync('python', ['tools/gen_spread_comparison.py', '--stdout'])).toEqual(file);
  });

  it.each(Object.entries(oracle.rows))('preserves the units and signed quantities of %s', (symbol, expected) => {
    const row = bySymbol.get(symbol);
    if (!row) throw new Error('Missing spread ' + symbol);
    const { quantities, rewardRisk, ev, ...exact } = expected;
    expect(row).toMatchObject(exact);
    expect(row.legs.map(leg => leg.quantity)).toEqual(quantities);
    expect(Math.abs(row.rewardRisk - rewardRisk)).toBeLessThanOrEqual(1e-9);
    if (ev === null) expect(row.ev).toBeNaN();
    else expect(Math.abs(row.ev - ev)).toBeLessThanOrEqual(1e-9);
  });

  it.each(Object.entries(oracle.ranking))('orders %s with stable ties and missing values last', (column, order) => {
    const rows = rankSpreads(all, column as SpreadSort);
    expect(rows.map(row => row.id)).toEqual(ids(order));
  });

  it.each(oracle.pins)('changes pins %s with %s without mutation', (before, id, after) => {
    expect(toggleSpreadPin(Object.freeze(Array.from(before)), id)).toEqual(Array.from(after));
  });

  it.each(oracle.comparisons)('resolves %s with pins %s from the current book', (active, pins, expected) => {
    const rows = compareSpreads(bySymbol.get(active) ?? null, all, Object.freeze(ids(pins)));
    expect(rows.map(row => row.id)).toEqual(ids(expected));
  });

  it.each(oracle.charts)('plots $symbols on a common price scale for lot $lot', fixture => {
    const book = makeRows(fixture.lot);
    const rows = Array.from(fixture.symbols, symbol => {
      const row = book.get(symbol);
      if (!row) throw new Error('Unexpected symbol ' + symbol);
      return row;
    });
    const chart = spreadChart(Object.freeze(rows), fixture.spot);
    if (!chart) throw new Error('Expected a curve');
    expect([chart.xMin, chart.xMax, chart.yMin, chart.yMax]).toEqual([
      fixture.prices.at(0), fixture.prices.at(-1), fixture.low, fixture.high,
    ]);
    expect(chart.series.map(curve => curve.id)).toEqual(ids(fixture.symbols));
    for (const [i, curve] of chart.series.entries()) {
      expect(curve.points.map(point => point.price)).toEqual(fixture.prices);
      for (const [j, point] of curve.points.entries()) {
        const reference = fixture.payouts[i]?.[j];
        if (reference === undefined) throw new Error('Missing payout');
        expect(Math.abs(point.pnl - reference)).toBeLessThanOrEqual(1e-9);
      }
    }
  });

  it('does not invent a ranking when a single leg fails the real liquidity or debit gate', () => {
    const excluded = debitRow({ ...bull, eligibleForAutoRanking: false }, 100);
    const tooSmall = debitRow({ ...bear, debit: .09 }, 100);
    expect(rankSpreads([excluded, tooSmall], 'return')).toEqual([]);
    const eod = debitRow({ ...bull, usesEodRef: true, bidAskPctOfMid: NaN }, 100);
    expect(rankSpreads([eod, debitRow(bear, 100)], 'liquidity').map(r => r.id)).toEqual(ids('BA'));
  });

  it('does not mask unavailable inputs or replace a missing expected value with the edge', () => {
    const row = creditRow({ ...put, pop: NaN, expectedValuePerShare: NaN }, 100);
    expect(row.ev).toBeNaN();
    expect(row.probPct).toBeNaN();
    expect(debitRow(bull, NaN).risk).toBeNaN();
    expect(spreadChart([debitRow({ ...bull, shortPrice: NaN }, 100)], 100)).toBeNull();
    expect(spreadChart([creditRow(put, 0)], 100)).toBeNull();
    expect(spreadChart([row], NaN)).toBeNull();
    expect(spreadChart([], 100)).toBeNull();
    expect(spreadChart(all, 100)).toBeNull();
  });

  it.each(oracle.asymmetry)('bounds actual profit for $put/610 and 620/$call at credit $credit', sample => {
    for (const source of ['LOGNORMAL', 'BL_DENSITY']) {
      const inputs = {
        spot: 615, daysToExpiry: 30, rate: .04, dividendYield: 0, atmIv: .25, lotSize: 100,
        ...(source === 'BL_DENSITY' ? {
          densityNodes: [550, 580, 610, 640, 680].map(strike => ({ strike, densityQ: 1 })),
        } : {}),
        contracts: [
          { strike: sample.put, contractType: 'put', bid: 4.1, ask: 4.23 },
          { strike: 610, contractType: 'put', bid: 7.09, ask: 7.15 },
          { strike: 620, contractType: 'call', bid: sample.credit + 2.33, ask: 12.55 },
          { strike: sample.call, contractType: 'call', bid: 5.1, ask: 5.19 },
        ],
      } as const;
      const withoutIv = rankCreditStructures(inputs);
      if (source === 'LOGNORMAL') expect(withoutIv.bestIronCondor).toBeNull();
      else expect(withoutIv.bestIronCondor?.popSource).toBe('BL_DENSITY');
      // Keep the equality case at exactly ten net points, including both roots.
      const result = rankCreditStructures({
        ...inputs, feeRate: 0, contracts: inputs.contracts.map(c => ({ ...c, iv: .25 })),
      });
      const structure = result.bestIronCondor;
      if (!structure) throw new Error('Expected asymmetric condor');
      expect(structure.popSource).toBe(source);
      expect(structure.breakevens).toHaveLength(sample.roots.length);
      sample.roots.forEach((root, i) => {
        expect(Math.abs((structure.breakevens[i] ?? NaN) - root)).toBeLessThanOrEqual(1e-9);
      });
      const probability = source === 'LOGNORMAL' ? sample.lognormal : sample.uniform;
      expect(Math.abs(structure.pop - probability)).toBeLessThanOrEqual(1e-9);
    }
  });
});
