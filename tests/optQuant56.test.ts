import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { buildWhatIfHeatmapAndAttribution as build, evaluateWhatIfPoint,
  type WhatIfGreekPnlAttribution } from '../src/core/options/whatIfPayoff.js';

interface Case {
  name: string;
  model: 'american' | 'european';
  legs: [number, 'call' | 'put', number, number, number, number][];
  elapsedDays: number;
  dividendYield: number;
  targetSpot: number;
  targetIvShiftPts: number;
  expected: Partial<WhatIfGreekPnlAttribution>;
  changes?: number[][];
}
const cases = JSON.parse(readFileSync('fixtures/opt_quant56_reference.json','utf8')) as Case[];
function inputFor(c: Case) {
  const legs = c.legs.map(([quantity,contractType,strike,iv,days,entryPrice]) =>
    Object.freeze({ quantity, contractType, strike, iv, timeToExpiry:days/365, entryPrice }));
  return Object.freeze({ referenceSpot:100, rate:.05, dividendYield:c.dividendYield, model:c.model,
    contracts:2, contractMultiplier:100, oneSigmaMoveAbs:1, elapsedDays:c.elapsedDays,
    targetSpot:c.targetSpot, targetIvShiftPts:c.targetIvShiftPts, legs:Object.freeze(legs),
    horizonDte:Math.min(...c.legs.map(leg => leg[4])) });
}
function close(value: number, expected: number, key: string) {
  expect(Math.abs(value-expected),key).toBeLessThanOrEqual(1e-9);
}
function reconcile(a: WhatIfGreekPnlAttribution) {
  close(a.deltaPnl+a.gammaPnl+a.thetaPnl+a.vegaPnl+a.vannaPnl+a.vommaPnl+a.charmPnl,
    a.explainedPnl,'seven Greeks');
  close(a.explainedPnl+a.extendedResidualPnl,a.totalBsmPnl,'mark change');
  close(a.basePositionPnl+a.totalBsmPnl,a.totalPositionPnl,'since entry');
  close(a.extendedResidualPnl+a.vannaPnl+a.vommaPnl+a.charmPnl,a.residualPnl,'legacy residual');
}
const spread = cases.find(c => c.name === 'spread');
if (!spread?.changes) throw Error('missing spread grid');
const grid = spread.changes;
const input = inputFor(spread);

describe('OPT-QUANT-5.6 P&L Explain', () => {
  it.each(cases)('matches book-level derivatives and repricing for $name', c => {
    const request = inputFor(c);
    const a = build(request).attribution;
    expect(Object.keys(c.expected)).toHaveLength(12);
    for (const key of Object.keys(c.expected) as (keyof WhatIfGreekPnlAttribution)[]) {
      close(a[key],c.expected[key] ?? NaN,key);
    }
    reconcile(a);
    const point = evaluateWhatIfPoint({ ...request, spot:c.targetSpot, ivShiftPts:c.targetIvShiftPts });
    close(a.totalPositionPnl,point.pnlTn,'curve point');
  });

  it('reconciles every cell with the selected scenario', () => {
    const matrix = build(input);
    expect(matrix.cells.flat()).toHaveLength(49);
    for (const cell of matrix.cells.flat()) {
      const { rowIndex:row, colIndex:col, attribution:a } = cell;
      close(a.totalBsmPnl,grid[row]?.[col] ?? NaN,'grid');
      expect(a.totalPositionPnl).toBe(cell.pnlUsd);
      reconcile(a);
      expect(build({ ...input, selectedCell:{ row,col } }).attribution).toEqual(a);
    }
  });

  it('rescales daily theta to the same year fraction as charm and repricing', () => {
    const a = build({ ...input, secondsPerYear:252*86400, elapsedDays:input.elapsedDays*252/365 }).attribution;
    close(a.thetaPnl,spread.expected.thetaPnl ?? NaN,'theta');
    close(a.charmPnl,spread.expected.charmPnl ?? NaN,'charm');
    close(a.extendedResidualPnl,spread.expected.extendedResidualPnl ?? NaN,'residual');
  });

  it('uses a valid lattice mark when the target vega stencil is outside the tree domain', () => {
    const lattice = { ...input, model:'american' as const, dividendYield:0, rate:.04998, elapsedDays:0,
      horizonDte:365, legs:[{ contractType:'call' as const, strike:100, timeToExpiry:1,
        iv:.2, quantity:1, entryPrice:5, steps:1 }] };
    const cell = build(lattice).cells[0]?.[3];
    const selected = build({ ...lattice, selectedCell:{ row:0,col:3 } });
    expect(Number.isFinite(cell?.pnlUsd)).toBe(true);
    expect(selected.attribution).toEqual(cell?.attribution);
    reconcile(selected.attribution);
  });

  it('keeps the exact change independent of the entry debit', () => {
    const adjusted = build({ ...input, legs:input.legs.map(l => ({ ...l, entryPrice:1e10 })) });
    const base = build(input).attribution;
    expect(adjusted.attribution.totalBsmPnl).toBe(base.totalBsmPnl);
    expect(adjusted.attribution.totalPositionPnl).not.toBe(base.totalPositionPnl);
  });

  it('keeps smile motion in the residual and abstains beyond support', () => {
    const sticky = { ...input, stickyMode:'STICKY_DELTA' as const,
      smileIv:(delta: number) => .21-.06*delta };
    const a = build(sticky).attribution;
    reconcile(a);
    const point = evaluateWhatIfPoint({ ...sticky, spot:input.targetSpot, ivShiftPts:input.targetIvShiftPts });
    close(a.totalPositionPnl,point.pnlTn,'sticky delta');
    const gaps = build({ ...sticky, smileIv:(d: number) => d < -.8 ? NaN : .25, targetSpot:1 });
    expect(gaps.cells.flat()).toHaveLength(49);
    expect(gaps.attribution.explainedPnl).toBeNaN();
    expect(gaps.attribution.extendedResidualPnl).toBeNaN();
    expect(gaps.attribution.deltaPnl).toBeNaN();
    expect(build({ ...input, rate:NaN }).attribution.basePositionPnl).toBeNaN();
  });

  it('renders all seven terms and only the extended residual offline', async () => {
    const path = '../web/src/components/options/WhatIfPayoffSimulator.tsx';
    const { WhatIfPayoffSimulator } = await import(/* @vite-ignore */ path) as { WhatIfPayoffSimulator: unknown };
    const web = createRequire(new URL('../web/package.json', import.meta.url));
    const react = web('react') as { createElement(type: unknown, props: unknown): unknown };
    const server = web('react-dom/server') as { renderToStaticMarkup(el: unknown): string };
    const html = server.renderToStaticMarkup(react.createElement(WhatIfPayoffSimulator,
      { ...input, spot:100, modelLabel:'BSM', structureLabel:'Spread' }));
    const panel = html.split('P&amp;L Explain')[1] ?? '';
    for (const term of ['Delta','Gamma','Theta','Vega','Vanna','Vomma','Charm','Residuo']) {
      expect(panel.split('>'+term+'<')).toHaveLength(2);
    }
    expect(panel).toContain('P&amp;L inicial');
    expect(panel).toContain('P&amp;L posición');
    expect(panel).not.toMatch(/NaN|Infinity/);
  });
});
