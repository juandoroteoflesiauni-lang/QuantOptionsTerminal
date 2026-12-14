import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveWhatIfPricing } from '../src/core/options/whatIfPricingContext.js';
import { buildWhatIfHeatmapAndAttribution, evaluateWhatIfPoint, simulateWhatIfPayoffSurface }
  from '../src/core/options/whatIfPayoff.js';

const ref = JSON.parse(readFileSync('fixtures/opt_quant55_reference.json','utf8')) as {
  floors: Record<string,number>;
  cut: number; expiry: number; ex: number; base: number; fixed: number; shifted: number;
  front: number; calendar: number; cash: number[]; early: number; europeanPut: number; grid: number[][];
};
const close = (actual: number | undefined, target: number | undefined) => { expect(Math.abs((actual ?? NaN) - (target ?? NaN))).toBeLessThanOrEqual(1e-9); };

function slice(expiryCode: string, expiryUtcSec: number, iv: number) {
  const expiry = { expiryCode, expiryUtcSec, expirationDate: expiryCode };
  const calls = [90,100,110].map(strike => Object.freeze({ ...expiry, contractType:'call' as const,
    symbol:expiryCode+'C'+String(strike), strike, iv:iv+(100-strike)*.002 }));
  const puts = [{ ...expiry, contractType:'put' as const, symbol:expiryCode+'P100', strike:100, iv }];
  return { ...expiry, calls, puts };
}
const expiry = slice('A',ref.expiry,.2);
const chain = Object.freeze({ asOfUtcSec:ref.cut, spot:100, rate:.05, dividendYield:0,
  contractMultiplier:100, market:'AR' as const, expiries:[expiry] });
const order = Object.freeze({ expiryCode:'A', strike:100, contractType:'call' as const, quantity:1, entryPrice:2 });
const put = { ...order, contractType:'put' as const };
const row = { ...expiry.puts[0], contractType:'put' as const, strike:100, expirationDate:'A',
  expiryUtcSec:ref.expiry, ticker:'AP100', ownIv:.2, providerIv:null, ivSource:'OWN', exerciseStyle:'EUROPEAN' };
const us = { ...chain, usAsOfUtcSec:ref.cut, market:'US' as const, spot:50, usRows:[row] };
const scenario = { elapsedDays:3, ivShiftPts:2, referenceSpot:100 };
function requirePricing(value: ReturnType<typeof resolveWhatIfPricing>) {
  if (!value) throw Error('missing context');
  return { ...value, ...scenario };
}

describe('OPT-QUANT-5.5', () => {
  it('distinguishes exercise styles at an immediate exercise boundary', () => {
    const eu = requirePricing(resolveWhatIfPricing(us,[put]));
    expect(eu.model).toBe('european');
    close(evaluateWhatIfPoint(eu).valuePerUnitT0,ref.europeanPut);
    const am = requirePricing(resolveWhatIfPricing({ ...us, usRows:[{ ...row, exerciseStyle:'AMERICAN' }] },[put]));
    expect(am.model).toBe('american');
    close(evaluateWhatIfPoint(am).valuePerUnitT0,ref.early);
    close(evaluateWhatIfPoint({ ...am, ivShiftPts:0 }).pnlTn,100*(ref.early-2));
  });

  it('preserves all 49 grid values, point, curve and selected attribution', () => {
    const input = requirePricing(resolveWhatIfPricing(chain,[order]));
    const surface = simulateWhatIfPayoffSurface({ ...input, extraSpots:[102] });
    close(surface.atSpot.valuePerUnitT0,ref.base);
    close(surface.curve.find(p => p.spot === 102)?.pnlTn,100*(ref.fixed-2));
    const matrix = buildWhatIfHeatmapAndAttribution({ ...input, oneSigmaMoveAbs:1, selectedCell:{ row:4,col:6 } });
    expect(matrix.cells.flat()).toHaveLength(49);
    matrix.cells.forEach((cells,i) => { cells.forEach((cell,j) => {
      close(cell.pnlUsd,ref.grid[i]?.[j]);
      close(evaluateWhatIfPoint({ ...input, spot:cell.spot, ivShiftPts:cell.ivShiftPts }).pnlTn,cell.pnlUsd);
    }); });
    close(matrix.attribution.totalPositionPnl,ref.grid[4]?.[6]);
  });

  it('solves signed delta independently and keeps unsupported cells as gaps', () => {
    const base = requirePricing(resolveWhatIfPricing(chain,[order]));
    if (!base.smileIv) throw Error('missing smile');
    const input = { ...base, smileIv:base.smileIv, stickyMode:'STICKY_DELTA' as const };
    close(evaluateWhatIfPoint({ ...input, spot:102 }).valuePerUnitTn,ref.shifted);
    const curve = simulateWhatIfPayoffSurface({ ...input, spotRangePct:.55, extraSpots:[102,150] }).curve;
    close(curve.find(p => p.spot === 102)?.pnlTn,100*(ref.shifted-2));
    expect(curve.find(p => p.spot === 150)?.pnlTn).toBeNaN();
    close(curve.find(p => p.spot === 150)?.pnlExpiry,4800);
    const matrix = buildWhatIfHeatmapAndAttribution({ ...input, targetSpot:150 });
    expect(matrix.cells.flat()).toHaveLength(49);
    expect(matrix.attribution.totalPositionPnl).toBeNaN();
    expect(resolveWhatIfPricing(chain,[put])?.smileIv).toBeUndefined();
  });

  it('preserves 361 seconds to the front and the actual back maturity', () => {
    const front = slice('A',ref.cut+361,.2);
    const back = slice('B',ref.cut+86400,.3);
    const input = requirePricing(resolveWhatIfPricing({ ...chain, expiries:[front,back] },
      [{ ...order, quantity:-1 },{ ...order, expiryCode:'B' }]));
    close(input.horizonDte,361/86400);
    close(evaluateWhatIfPoint({ ...input, legs:input.legs.slice(0,1) }).valuePerUnitT0,-ref.front);
    const point = evaluateWhatIfPoint({ ...input, spot:102, ivShiftPts:0 });
    close(point.valuePerUnitExpiry,ref.calendar);
    close(point.valuePerUnitTn,ref.calendar);
  });

  it('removes published cash at ex, without double counting carry', () => {
    const dividend = { publishedUtcSec:ref.cut, exUtcSec:ref.ex, amount:2 };
    const cash = { ...chain, dividends:[dividend] };
    const input = requirePricing(resolveWhatIfPricing(cash,[put]));
    expect(input.modelLabel).toContain('CRR');
    [0,960000,960001].forEach((s,i) => {
      close(evaluateWhatIfPoint({ ...input, elapsedDays:s/86400, ivShiftPts:0 }).valuePerUnitTn,ref.cash[i]);
    });
    expect(resolveWhatIfPricing({ ...cash, dividendYield:.01 },[put])).toBeNull();
    expect(resolveWhatIfPricing({ ...cash, dividends:[{ ...dividend, publishedUtcSec:ref.cut+1 }] },[put])).toBeNull();
    expect(resolveWhatIfPricing({ ...cash, dividends:[dividend,dividend] },[put])).toBeNull();
  });

  it('recovers adjusted BYMA spot and rate from contractual IV bounds', () => {
    const calls = expiry.calls.map(c => ({ ...c, mark:ref.base, ivResolution: {
      modelStatus:'SOLVED_AMERICAN', impliedVol:c.iv,
      bounds:{ upper:100, europeanFloor:ref.floors[String(c.strike)] ?? null },
    } }));
    const native = { ...chain, spot:101, rate:.04, bymaRateShift:0, expiries:[{ ...expiry,calls }] };
    const input = requirePricing(resolveWhatIfPricing(native,[{ ...order,symbol:'AC100' }]));
    expect(resolveWhatIfPricing({ ...native,
      dividends:[{ publishedUtcSec:ref.cut, exUtcSec:ref.ex, amount:2 }] },[order])).toBeNull();
    close(input.spot,100);
    close(input.legs[0]?.rate,.05);
    close(evaluateWhatIfPoint(input).valuePerUnitT0,ref.base);
    const future = calls.map(c => c.strike < 110 ? { ...c, quoteAsOfUtcSec:ref.cut+1 } : c);
    expect(resolveWhatIfPricing({ ...native, expiries:[{ ...expiry,calls:future }] },
      [{ ...order, strike:110 }])).toBeNull();
    const inconsistent = calls.map(c => c.strike === 90 ? { ...c, ivResolution:{
      ...c.ivResolution,bounds:{ upper:100, europeanFloor:15 },
    } } : c);
    expect(resolveWhatIfPricing({ ...native, expiries:[{ ...expiry,calls:inconsistent }] },[order])).toBeNull();
    expect(resolveWhatIfPricing({ ...chain, bymaRateShift:0 },[order])).toBeNull();
    expect(resolveWhatIfPricing(chain,[{ ...order,symbol:'AC100' }])).toBeNull();
  });

  it('renders model, clock, and smile availability offline', async () => {
    const component = '../web/src/components/options/WhatIfPayoffSimulator.tsx';
    const { WhatIfPayoffSimulator } = await import(/* @vite-ignore */ component) as { WhatIfPayoffSimulator: unknown };
    const web = createRequire(new URL('../web/package.json', import.meta.url));
    const react = web('react') as { createElement(type: unknown, props: unknown): unknown };
    const server = web('react-dom/server') as { renderToStaticMarkup(el: unknown): string };
    const render = (ctx: ReturnType<typeof resolveWhatIfPricing>) => server.renderToStaticMarkup(
      react.createElement(WhatIfPayoffSimulator,{ ...requirePricing(ctx),structureLabel:'Test' }));
    const html = render(resolveWhatIfPricing({ ...chain,expiries:[slice('A',ref.cut+361,.2)] },[order]));
    expect(html).toContain('BS2002');
    expect(html).toContain('0.10 h hasta vencimiento');
    expect(html).toContain('Sticky delta — sin sonrisa válida');
    expect(html).not.toMatch(/NaN|Infinity/);
    expect(render(resolveWhatIfPricing(us,[put]))).toContain('Total BSM');
    expect(render(resolveWhatIfPricing(chain,[order]))).toContain('>Sticky delta</option>');
  });

  it('requires matching quote evidence when US chain clocks differ', () => {
    const newer = { ...us, asOfUtcSec:ref.cut+120 };
    expect(resolveWhatIfPricing(newer,[put])).toBeNull();
    const combine = (stamp: number) => resolveWhatIfPricing({ ...newer,
      expiries:[{ ...expiry, puts:expiry.puts.map(c => ({ ...c, quoteAsOfUtcSec:stamp })) }],
      usRows:[{ ...row, quoteTimestampUtcSec:stamp }] },[put]);
    expect(combine(ref.cut+60)).toBeNull();
    expect(combine(ref.cut)?.model).toBe('european');
    expect(resolveWhatIfPricing({ ...us, usAsOfUtcSec:NaN },[put])).toBeNull();
  });

  it('rejects ambiguous or missing evidence atomically', () => {
    for (const patch of [{ ivSource:'ATM_FALLBACK' },{ exerciseStyle:'UNKNOWN' },{ ownIv:NaN },
      { exerciseStyleConflict:'UNSUPPORTED_BERMUDAN_STYLE' },{ quoteTimestampUtcSec:ref.cut+1 },
      { expiryUtcSec:ref.expiry+1 },{ ivQualityStatus:'STALE_INPUT' }]) {
      expect(resolveWhatIfPricing({ ...us, usRows:[{ ...row,...patch }] },[put])).toBeNull();
    }
    expect(resolveWhatIfPricing({ ...us, usRows:[row,row] },[put])).toBeNull();
    for (const patch of [{ rate:NaN },{ spot:0 },{ asOfUtcSec:ref.cut*1000 },{ asOfUtcSec:ref.expiry },
      { expiries:[expiry,expiry] },{ contractMultiplier:NaN }]) {
      expect(resolveWhatIfPricing({ ...chain,...patch },[order])).toBeNull();
    }
    expect(resolveWhatIfPricing(chain,[order,{ ...order, expiryCode:'missing' }])).toBeNull();
  });
});
