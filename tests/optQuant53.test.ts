import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { diagnoseRiskNeutralGrid, type QDiagnostics, type QTails } from '../src/core/options/riskNeutralDiagnostics.js';
import { extractRiskNeutralDistributionQ, extractRiskNeutralDistributionWithDiagnostics } from '../src/core/options/probabilisticDivergence.js';
import { calibrateSviSurface, type SviExpiry } from '../src/core/options/sviSurface.js';

type Grid = Pick<QDiagnostics,'positiveMass'|'negativeMass'|'firstMoment'|'repairL1'> & {
  strikes: number[]; signed: number[]; repaired: number[];
};
type Ref = QTails & { grid: Grid };
const ref = JSON.parse(readFileSync('fixtures/opt_quant53_reference.json','utf8')) as {
  grids: Grid[]; flat: Ref; skew: Ref;
};
const previous = JSON.parse(readFileSync('fixtures/opt_quant5_reference.json','utf8')) as { surfaces: SviExpiry[] };
function close(actual: number, expected: number) {
  expect(Math.abs(actual-expected)).toBeLessThanOrEqual(1e-9);
}
function compare(q: QDiagnostics, g: Grid) {
  for (const key of ['positiveMass','negativeMass','firstMoment','repairL1'] as const) close(q[key],g[key]);
  close(q.signedMass,g.positiveMass-g.negativeMass);
  close(q.gridMomentMinusForward,g.firstMoment-100);
  expect(q.signedDensity).toHaveLength(g.signed.length);
  g.signed.forEach((x,i) => { close(q.signedDensity[i] ?? NaN,x); });
}

describe('OPT-QUANT-5.3 | finite grid vs model wings', () => {
  ref.grids.forEach((g,i) => { it('integrates signed cells and exact L1 '+String(i), () => {
    const q = diagnoseRiskNeutralGrid(Object.freeze(g.strikes),Object.freeze(g.signed),100,Object.freeze(g.repaired));
    compare(q,g);
    expect(q.support).toBe('FINITE_GRID');
    expect(q.tails).toBeNull();
    expect(q.forwardError).toBeNaN();
    expect(q.massError).toBeNaN();
  }); });

  it('abstains on invalid grids, nonfinite inputs and overflow', () => {
    for (const x of [[1], [1,1], [2,1], [0,1], [NaN,1], [1,Infinity], [1,Number.MAX_VALUE]]) {
      expect(diagnoseRiskNeutralGrid(x,[1,2],100).support).toBe('UNAVAILABLE');
    }
    for (const q of [diagnoseRiskNeutralGrid([1,2],[1,NaN],100),
      diagnoseRiskNeutralGrid([1,2],[1,2],NaN),diagnoseRiskNeutralGrid([1,2],[1,2],100,[1])]) {
      expect(q.negativeMass).toBeNaN();
    }
  });

  for (const [name, width, peak, smooth] of [
    ['narrow',5,.2,false], ['regular',40,.2,false], ['crossing',40,.5,false], ['short PCHIP',40,.5,true],
  ] as const) it('preserves legacy BL fields and reports pre-clipping density: '+name, () => {
    const input = Object.freeze({ spot: 100, rate: .03, dividendYield: .01, timeToExpiry: .25,
      smoothTotalVariancePchip: smooth, dte: smooth ? 1 : 90,
      nodes: Object.freeze(Array.from({length:81},(_,i) => Object.freeze({
        strike: 100+(i-40)*width/40, iv: i === 40 ? peak : .2, bid: 1, ask: 1.01,
      }))) });
    const { diagnostics: q, ...legacy } = extractRiskNeutralDistributionWithDiagnostics(input);
    expect(legacy).toEqual(extractRiskNeutralDistributionQ(input));
    expect(legacy.normalizedArea).toBe(1);
    close(q.forward,100*Math.exp(.005));
    close(q.effectiveMass,legacy.rawArea);
    expect(q.signedDensity).toEqual(legacy.nodes.map(n => Math.exp(.0075)*n.d2CdK2));
    if (width === 5) expect(q.signedMass).toBeLessThan(.4);
    if (peak === .5) {
      expect(q.negativeMass).toBeGreaterThan(0);
      expect(q.repairL1).toBeGreaterThan(0);
    } else close(q.repairL1,0);
  });

  it('exposes no fabricated mass when BL has no usable strikes', () => {
    const q = extractRiskNeutralDistributionWithDiagnostics({
      spot:100,rate:0,dividendYield:0,timeToExpiry:.25,nodes:[],
    });
    expect(q.status).toBe('NO_DATA');
    expect(q.diagnostics.signedMass).toBeNaN();
  });

  for (const name of ['flat','skew'] as const) it('matches independent call derivatives and tails '+name, () => {
    const r = ref[name];
    const flat = { forwardPrice:100, timeToExpiryYears:.25,
      nodes:r.grid.strikes.map(strike => ({ strike, ivDecimal:.2 })) };
    const slice = calibrateSviSurface('US',name === 'flat' ? [flat] : previous.surfaces).slices[0];
    if (!slice) throw Error('Missing slice');
    const q = slice.diagnostics(Object.freeze(r.grid.strikes));
    compare(q,r.grid);
    expect(q.support).toBe('GRID_WITH_MODEL_TAILS');
    for (const key of ['leftMass','rightMass','leftMoment','rightMoment'] as const)
      close(q.tails?.[key] ?? NaN,r[key]);
    close(q.massError,r.grid.positiveMass+r.leftMass+r.rightMass-1);
    close(q.forwardError,r.grid.firstMoment+r.leftMoment+r.rightMoment-100);
    const fine = slice.diagnostics(Array.from({length:4001},(_,i) => 75+55*i/4000));
    expect(Math.abs(fine.forwardError)).toBeLessThan(Math.abs(q.forwardError));
    expect(Math.abs(fine.massError)).toBeLessThan(Math.abs(q.massError));
    expect(slice.diagnostics([100,100]).support).toBe('UNAVAILABLE');
    expect(calibrateSviSurface('US',[{ ...flat,nodes:[] }]).slices[0]?.diagnostics([90,110]).support)
      .toBe('UNAVAILABLE');
  });
});
