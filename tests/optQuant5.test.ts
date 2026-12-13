import { readFileSync } from 'node:fs';
import { buildUsOptionsIntelligenceSnapshot, filterSnapshotByMode, validateSnapshotIntegrity } from '../src/core/options/usOptionsIntelligenceExport.js';
import type { RawUsOptionsSnapshotInput } from '../src/core/options/usOptionsIntelligenceExportTypes.js';
import { renderUsOptionsSnapshotMarkdown } from '../src/core/options/usOptionsSnapshotMarkdown.js';
import { describe, expect, it } from 'vitest';
import { calibrateSviSurface, sviButterflyFree, sviCalendarFree, type SviExpiry } from '../src/core/options/sviSurface.js';
import { eventVol, classifyForward } from '../src/core/options/eventVol.js';
import { conditionalPhysicalDensity } from '../src/core/options/conditionalPhysicalDensity.js';
import { V22_PRE_HOLDOUT_2026_05_28 as snapshots } from '../src/core/volatility/v22PromotedSnapshots.js';
import { evaluateWhatIfPoint, simulateWhatIfPayoffSurface, buildWhatIfHeatmapAndAttribution } from '../src/core/options/whatIfPayoff.js';

const ref = JSON.parse(readFileSync('fixtures/opt_quant5_reference.json','utf8')) as {
  edges: number[];
  surfaces: (SviExpiry & { iv: number[]; density: number[]; masses: number[] })[];
  event: { dw: number; variance: number; move: number };
  prices: number[];
  physical: { h: number; sigma: number; paths: number[]; mass: number[] }[];
  payoff: { call: number; crr: number; sticky: number; expiry: number; vomma: number; vanna: number; charm: number };
};

function at<T>(values: readonly T[], i: number): T {
  const value = values.at(i);
  if (value === undefined) throw new Error(`Missing test value at ${String(i)}`);
  return value;
}
function close(actual: number, expected: number) {
  expect(Math.abs(actual-expected)).toBeLessThanOrEqual(1e-9);
}
function compare(actual: readonly number[], expected: readonly number[]) {
  expect(actual.length).toBe(expected.length);
  actual.forEach((v,i) => { close(v, at(expected,i)); });
}

describe('SVI / Breeden-Litzenberger', () => {
  for (const market of ['US','BYMA'] as const) it(market+' including wings and both tail bins', () => {
    const input = Object.freeze([...ref.surfaces].reverse());
    const surface = calibrateSviSurface(market,input);
    expect(surface.valid).toBe(true);
    surface.slices.forEach((s,i) => {
      const r = at(ref.surfaces,i);
      close(s.rmse,0);
      compare(ref.edges.map(k => s.evaluateSviIvAtStrike(Math.log(k/100))),r.iv);
      compare(ref.edges.map(k => s.densityAtStrike(k)),r.density);
      compare(s.binMass(ref.edges),r.masses);
      expect(s.densityAtStrike(-1)).toBeNaN();
    });
  });
  it('rejects interior and far-wing arbitrage, duplicate tenors and insufficient nodes', () => {
    const s = { a: .02, b: .06, m: 0, rho: -.25, sigma: .18 };
    expect(sviButterflyFree({ ...s, b: 1.4, sigma: .01 })).toBe(false);
    expect(sviCalendarFree(s,{ ...s, a: 3, b: .059 })).toBe(false);
    expect(sviCalendarFree(s,{ ...s, a: .001, b: .08 })).toBe(false);
    expect(sviCalendarFree(s,s)).toBe(true);
    const r = at(ref.surfaces,0);
    expect(calibrateSviSurface('US',[r,r]).valid).toBe(false);
    const bad = calibrateSviSurface('US',[{ ...r,nodes: r.nodes.slice(0,4) }]);
    expect(at(bad.slices,0).densityAtStrike(100)).toBeNaN();
    const flat = { ...r, nodes: r.nodes.map(n => ({ ...n, ivDecimal: .2 })) };
    expect(at(calibrateSviSurface('BYMA',[flat]).slices,0).binMass([250])[1]).toBeGreaterThan(0);
    close(at(calibrateSviSurface('BYMA',[flat]).slices,0).evaluateSviIvAtStrike(-5),.2);
  });
});

describe('event attribution', () => {
  const base = { nearIv: .30, farIv: .24, nearTimeToExpiry: 10/365, farTimeToExpiry: 30/365,
    nearExpirySec: 1700000000, farExpirySec: 1701728000, asOfUtcSec: 1699136000,
    sessions: 13, sigmaDiff: .12, catalysts: [
      { kind: 'Earnings', utcSec: 1700000000 }, { kind: 'CPI', utcSec: 1700000001 },
      { kind: 'FOMC', utcSec: 1701728000 }, { kind: 'CPI', utcSec: 1701728001 },
    ] } as const;
  it('attributes the joint premium only once on (T1,T2]', () => {
    const e = eventVol(base);
    expect(e.status).toBe('EVENT_INVERSION');
    expect(e.events.map(x => x.kind)).toEqual(['CPI','FOMC']);
    expect(e.frontEvents).toHaveLength(1);
    close(e.deltaVariance,ref.event.dw);
    close(e.eventVariance,ref.event.variance);
    close(e.impliedEventMovePct,ref.event.move);
    expect(eventVol({ ...base, sigmaDiff: NaN }).eventVariance).toBeNaN();
    expect(eventVol({ ...base, catalysts: [] }).status).toBe('IV_INVERSION');
    expect(eventVol({ ...base, farIv: .1 }).status).toBe('CALENDAR_ARB');
    expect(eventVol({ ...base, sigmaDiff: 2 }).eventVariance).toBe(0);
  });
  it('exports only catalysts published by capture time and gives negative variance priority', () => {
    const capturedAtUtcSec = Date.parse('2025-01-10T21:00:00Z')/1000;
    const build = (offset: number, farIv: number) => {
      const slices = ['2025-01-17','2025-01-24'].map((expirationDate,i) =>
        ({ expirationDate, ivAtm: i === 0 ? .3 : farIv }));
      const usSnapshot = { asOfUtcSec: capturedAtUtcSec, symbol: 'SPY',
        volSurfaceSummary: { slices }, terminalEngines: { volAnalyticsSuite: {
          rvWindows: { rv20: { currentPct: 12 } }, expiriesByCode: {},
        } },
        catalysts: { asOfUtcSec: capturedAtUtcSec+offset, macroEvents: [
          { kind: 'CPI', date: '2025-01-22', label: 'CPI', utcSec: capturedAtUtcSec+12*86400 },
        ] } } as unknown as RawUsOptionsSnapshotInput['usSnapshot'];
      const snapshot = buildUsOptionsIntelligenceSnapshot({
        request: { ticker: 'SPY', expirations: [], mode: 'swing', format: 'markdown', includeCharts: false },
        capturedAtUtcSec, usSnapshot, expiries: [], barsResponse: null, barsTimeframe: null,
        barsAsOfUtcSec: null, usVolSurface: null, liveSpotQuote: null, additionalRequestsCount: 0,
      });
      return renderUsOptionsSnapshotMarkdown(filterSnapshotByMode(snapshot),validateSnapshotIntegrity(snapshot)).markdown;
    };
    expect(build(0,.24)).toContain('Inversión de IV compatible con evento');
    expect(build(1,.24)).toContain('Inversión de IV sin atribución');
    expect(build(0,.15)).toContain('Arbitraje de calendario');
  });
  it('uses exchange holidays and distinguishes zero forward variance', () => {
    const s = classifyForward({ nearExpiryCode: '2025-01-17', farExpiryCode: '2025-01-24',
      nearTimeToExpiry: .125, farTimeToExpiry: .5, nearIv: .4, farIv: .2 },
      { asOfUtcSec: 1736000000, expirySeconds: new Map(), sigmaDiff: .2 });
    expect(s.event.sessions).toBe(4);
    expect(s.calendarArbFlag).toBe(false);
    expect(s.forwardIv).toBe(0);
    expect(s.status).toBe('OK');
    const boundary = eventVol({ ...base, nearIv: .45, farIv: .15, farTimeToExpiry: 90/365 });
    expect(boundary.deltaVariance).toBe(0);
  });
});

describe('FHS', () => {
  const asOfUtcSec = 1779912000;
  const sessions = ref.prices.map((_,i) => {
    const closeUtcSec = asOfUtcSec-(ref.prices.length-1-i)*86400;
    return { time: closeUtcSec-23400, closeUtcSec };
  });
  const bars = Object.freeze(ref.prices.map((close,i) => Object.freeze({
    time: at(sessions,i).time, open: close, high: close, low: close, close, volume: 1,
  })));
  const har = ([5,10] as const).map(horizonBars => ({ horizonBars, asOfUtcSec: at(bars,-1).time,
    status: 'VALID' as const, estimatorMode: 'LOG_HAR_OLS_RIDGE' as const,
    forecastDailyVariance: horizonBars === 5 ? .0001 : .000225 }));
  const base = { bars, sessions, asOfUtcSec, strikes: ref.edges, har };
  for (const { h, sigma, paths, mass } of ref.physical) it(`matches all paths H=${String(h)}`, () => {
    const snapshot = snapshots[h === 2 ? 2 : 5];
    const symbolLogVarLevel = Math.log(.00016)-at(snapshot.beta,0);
    const features13 = snapshot.featureMean.map((v,i) => v+(snapshot.centeredCols.includes(i) ? symbolLogVarLevel : 0));
    const clean = { asOfUtcSec, symbolLogVarLevel, features13, snapshot };
    const input = { ...base, horizonSessions: h, clean };
    const r = conditionalPhysicalDensity(input);
    close(r.horizonSigma,sigma);
    compare(r.terminalPrices,paths);
    compare(r.binMass,mass);
    if (h <= 5) expect(conditionalPhysicalDensity({ ...input,
      clean: { ...clean, asOfUtcSec: asOfUtcSec+1 } }).valid).toBe(false);
  });
  it('ignores future observations exactly and abstains on gaps or extrapolation', () => {
    for (let i = 35; i < 40; i++) {
      const input = { ...base, horizonSessions: 7, asOfUtcSec: at(sessions,i).closeUtcSec,
        har: har.map(x => ({ ...x, asOfUtcSec: at(bars,i).time })) };
      const full = conditionalPhysicalDensity(input);
      expect(full.valid).toBe(true);
      expect(full).toEqual(conditionalPhysicalDensity({ ...input, bars: bars.slice(0,i+1), sessions: sessions.slice(0,i+1) }));
    }
    expect(conditionalPhysicalDensity({ ...base,horizonSessions: 7,bars: bars.slice(1) }).valid).toBe(false);
    for (const bad of [NaN, at(sessions,3).closeUtcSec*1000]) {
      const corrupted = sessions.map((s,i) => i === 3 ? { ...s, closeUtcSec: bad } : s);
      expect(conditionalPhysicalDensity({ ...base,horizonSessions: 7,sessions: corrupted }).valid).toBe(false);
    }
    expect(conditionalPhysicalDensity({ ...base,horizonSessions: 22 }).valid).toBe(false);
    expect(conditionalPhysicalDensity({ ...base,horizonSessions: 7,har: [] }).horizonSigma).toBeNaN();
  });
});

describe('What-If', () => {
  const leg = Object.freeze({ contractType: 'call', strike: 100, iv: .25, quantity: 1, entryPrice: 5, timeToExpiry: .25 } as const);
  const base = { legs: [leg], spot: 103, referenceSpot: 103, rate: .04, dividendYield: 0,
    elapsedDays: 0, ivShiftPts: 3, horizonDte: 91 };
  it('expires intraday legs exactly, with later calendar legs still live', () => {
    for (const shift of [-20,15]) for (const d of [0,91]) {
      const input = { ...base, legs: [{ ...leg, timeToExpiry: (d+.25)/365 }], horizonDte: d, ivShiftPts: shift };
      close(evaluateWhatIfPoint(input).pnlExpiry,ref.payoff.expiry);
    }
    const calendar = { ...base, legs: [{ ...leg, quantity: -1 },{ ...leg, timeToExpiry: .5 }], ivShiftPts: 0 };
    close(evaluateWhatIfPoint(calendar).valuePerUnitExpiry,ref.payoff.call-3);
    expect(simulateWhatIfPayoffSurface({ ...calendar, dividendYield: .01 }).unlimitedLossExpiry).toBe(true);
    expect(simulateWhatIfPayoffSurface({ ...calendar, model: 'american', dividendYield: .01 }).unlimitedLossExpiry).toBe(false);
  });
  it('BS2002 without dividends, CRR with cash dividends, sticky delta root', () => {
    close(evaluateWhatIfPoint({ ...base, model: 'american' }).valuePerUnitT0,ref.payoff.call);
    close(evaluateWhatIfPoint({ ...base, model: 'american', legs: [{ ...leg, contractType: 'put',
      discreteDividends: [{ time: .07, amount: 2 }], steps: 12 }] }).valuePerUnitT0,ref.payoff.crr);
    close(evaluateWhatIfPoint({ ...base, stickyMode: 'STICKY_DELTA',
      smileIv: d => .2+.08*d }).valuePerUnitTn,ref.payoff.sticky);
    expect(evaluateWhatIfPoint({ ...base, stickyMode: 'STICKY_DELTA' }).pnlTn).toBeNaN();
  });
  it('identifies a negative asymptotic call slope and reconciles Taylor terms', () => {
    const ratio = simulateWhatIfPayoffSurface({ ...base, legs: [leg,{ ...leg, strike: 110, quantity: -2 }] });
    expect(ratio.unlimitedLossExpiry).toBe(true);
    expect(ratio.maxLossExpiry).toBe(-Infinity);
    const a = buildWhatIfHeatmapAndAttribution({ ...base, targetSpot: 107, elapsedDays: 3, targetIvShiftPts: 3 }).attribution;
    const us = buildWhatIfHeatmapAndAttribution({ ...base, model: 'american',
      targetSpot: 107, elapsedDays: 3, targetIvShiftPts: 3 }).attribution;
    close(us.vommaPnl,ref.payoff.vomma);
    close(a.vommaPnl,ref.payoff.vomma);
    close(a.vannaPnl,ref.payoff.vanna);
    close(a.charmPnl,ref.payoff.charm);
    close(a.extendedResidualPnl+a.vommaPnl+a.vannaPnl+a.charmPnl,a.residualPnl);
  });
});
