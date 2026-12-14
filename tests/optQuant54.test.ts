import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eventSnapshotAtChain, eventVol, classifyForward } from '../src/core/options/eventVol.js';
import { buildUsOptionsIntelligenceSnapshot } from '../src/core/options/usOptionsIntelligenceExport.js';
import type { RawUsOptionsSnapshotInput } from '../src/core/options/usOptionsIntelligenceExportTypes.js';

const ref = JSON.parse(readFileSync('fixtures/opt_quant54_reference.json','utf8')) as {
  balance: number; cut: number; start: number; end: number; sessions: number;
  budgets: { far: number; rv: number; delta: number; residual: number; variance: number|null; move: number|null }[];
  publications: number[]; prefixes: { cut: number; latest: number|null }[];
};
const { cut, start, end } = ref;
const capture = cut+86400;
const cpi = Object.freeze({ kind: 'CPI' as const, utcSec: start+86400 });
const publication = Object.freeze({ asOfUtcSec: cut, symbol: 'SPY', available: true,
  macroEvents: Object.freeze([cpi]), nextEarnings: null, lastEarnings: null });
const base = Object.freeze({ nearIv:.3, farIv:.24, nearTimeToExpiry:7/365, farTimeToExpiry:14/365,
  nearExpirySec:start, farExpirySec:end, asOfUtcSec:cut, sessions:ref.sessions,
  sigmaDiff:.12, catalysts:publication.macroEvents });
const pair = { nearExpiryCode:'2025-01-17', farExpiryCode:'2025-01-24',
  nearIv:.3, farIv:.24, nearTimeToExpiry:7/365, farTimeToExpiry:14/365 };
const request = { ticker:'SPY', expirations:[], mode:'swing', format:'markdown', includeCharts:false } as const;
const snapshot = { symbol:'SPY', asOfUtcSec:cut, catalysts:publication,
  volSurfaceSummary:{ slices:[
    { expirationDate:pair.nearExpiryCode, expirySec:start, ivAtm:.3 },
    { expirationDate:pair.farExpiryCode, expirySec:end, ivAtm:.24 },
  ] }, terminalEngines:{ volAnalyticsSuite:{ rvWindows:{ rv20:{ currentPct:12 } }, expiriesByCode:{} } } };
function report(stamp: number, captureTime = capture, chain = cut) {
  const usSnapshot = { ...snapshot, asOfUtcSec:chain, catalysts:{ ...publication, asOfUtcSec:stamp } };
  return buildUsOptionsIntelligenceSnapshot({ request, usSnapshot, capturedAtUtcSec:captureTime,
    expiries:[], barsResponse:null, barsTimeframe:null, barsAsOfUtcSec:null, usVolSurface:null,
    liveSpotQuote:null, additionalRequestsCount:0 } as unknown as RawUsOptionsSnapshotInput);
}
function compare(got: number, expected: number|null) {
  if (expected === null) expect(got).toBeNaN();
  else expect(Math.abs(got-expected)).toBeLessThanOrEqual(1e-9);
}

describe('OPT-QUANT-5.4 | chain-time event variance', () => {
  for (const row of ref.budgets) {
    it('preserves signed budget for IV '+String(row.far)+' RV '+String(row.rv), () => {
      const result = classifyForward({ ...pair, farIv:row.far }, { asOfUtcSec:cut,
        expirySeconds:new Map(), sigmaDiff:row.rv, macroEvents:publication.macroEvents });
      expect(result.event.sessions).toBe(ref.sessions);
      compare(result.event.deltaVariance,row.delta);
      compare(result.event.signedVarianceResidual,row.residual);
      compare(result.event.eventVariance,row.variance);
      compare(result.event.impliedEventMovePct,row.move);
      expect(result.calendarArbFlag).toBe(row.delta < 0);
    });
  }

  it('does not label rounding noise as a binary event', () => {
    const e = classifyForward({ ...pair, nearIv:.21,farIv:.18,nearTimeToExpiry:2/365,
      farTimeToExpiry:23/365,farExpiryCode:'2025-02-07' }, {
      asOfUtcSec:cut+5*86400, sigmaDiff:.18, expirySeconds:new Map(), macroEvents:[cpi],
    }).event;
    expect(e.sessions).toBe(14);
    expect(e.impliedEventMovePct).toBe(ref.balance);
    expect(e.status).toBe('IV_INVERSION');
  });

  it('uses one joint premium on (T1,T2] and retains placebo residuals', () => {
    const one = eventVol(base);
    const joint = eventVol({ ...base, catalysts:[{ kind:'CPI',utcSec:cut }, { kind:'Earnings',utcSec:start },
      cpi, { kind:'FOMC',utcSec:end }, { kind:'CPI',utcSec:end+1 }] });
    expect(joint.events.map(e => e.utcSec)).toEqual([cpi.utcSec,end]);
    expect(joint.frontEvents.map(e => e.utcSec)).toEqual([start]);
    expect(joint.eventVariance).toBe(one.eventVariance);
    const placebo = eventVol({ ...base, catalysts:[] });
    expect(placebo.signedVarianceResidual).toBe(one.signedVarianceResidual);
    expect(placebo.eventVariance).toBeNaN();
    for (const change of [{ sessions:0 }, { sigmaDiff:NaN }, { sigmaDiff:1e200 },
      { asOfUtcSec:cut*1000 }, { nearExpirySec:end }]) {
      const invalid = eventVol({ ...base, ...change });
      expect(invalid.signedVarianceResidual).toBeNaN();
      expect(invalid.impliedEventMovePct).toBeNaN();
    }
  });

  it('agrees exactly with independent publication prefixes and ignores later revisions', () => {
    const releases = Object.freeze([...ref.publications].reverse().map(asOfUtcSec =>
      Object.freeze({ ...publication, asOfUtcSec })));
    for (const p of ref.prefixes) {
      const actual = eventSnapshotAtChain('SPY',p.cut,capture,releases);
      expect(actual.catalysts?.asOfUtcSec ?? null).toBe(p.latest);
      expect(actual).toEqual(eventSnapshotAtChain('SPY',p.cut,capture,
        releases.filter(r => r.asOfUtcSec <= p.cut)));
    }
    for (const stamp of [NaN,cut+.5,cut*1000,capture+1]) {
      expect(eventSnapshotAtChain('SPY',stamp,capture,releases).catalysts).toBeNull();
    }
    for (const patch of [{ available:false }, { symbol:'QQQ' }, { asOfUtcSec:cut+1 }]) {
      expect(eventSnapshotAtChain('SPY',cut,capture,[{ ...publication,...patch }]).catalysts).toBeNull();
    }
  });

  it('keeps the same chain across midnight and excludes later publications', () => {
    const atCut = report(cut,cut);
    const delayed = report(cut);
    expect(delayed.volatility.termStructureTop6).toEqual(atCut.volatility.termStructureTop6);
    expect(delayed.timestamps.catalystsAsOf?.utcSec).toBe(cut);
    const row = delayed.volatility.termStructureTop6.at(-1);
    expect(row?.event?.status).toBe('EVENT_INVERSION');
    expect(row?.event?.sessions).toBe(4);
    const late = report(cut+1);
    expect(late.timestamps.catalystsAsOf).toBeNull();
    expect(late.volatility.termStructureTop6.at(-1)?.event?.status).toBe('IV_INVERSION');
    expect(report(cut,cut-1).volatility.termStructureTop6.at(-1)?.event).toBeUndefined();
  });

  it('prices hydrated term points with the same calendar day as the chain', () => {
    const expiries = snapshot.volSurfaceSummary.slices.map(s => ({
      expirationDate:s.expirationDate, expiryUtcSec:s.expirySec, contracts:[],
      volAnalyticsExpiry:{ daysToExpiry:6, expectedCone:{ horizonMove1SigmaPct:99 } },
      exposureSummary:null, volSlice:s, sourceKind:'EXPIRY_ENDPOINT',
    }));
    const data = { request:{ ...request, expirations:expiries.map(e => e.expirationDate) },
      usSnapshot:{ ...snapshot, volSurfaceSummary:{ slices:[] }, envelope:{ snapshot:{ metrics:{ spot:100 } } } },
      capturedAtUtcSec:capture, expiries, barsResponse:null, barsTimeframe:null,
      barsAsOfUtcSec:null, usVolSurface:null, liveSpotQuote:null, additionalRequestsCount:0,
    } as unknown as RawUsOptionsSnapshotInput;
    const delayed = buildUsOptionsIntelligenceSnapshot(data).volatility.termStructureTop6;
    const original = buildUsOptionsIntelligenceSnapshot({ ...data, capturedAtUtcSec:cut }).volatility.termStructureTop6;
    expect(delayed).toEqual(original);
    expect(delayed.map(p => p.daysToExpiry)).toEqual([7,14]);
    expect(delayed[0]?.em1SigmaUsd).toBeCloseTo(30*Math.sqrt(7/365),10);
    expect(delayed[0]?.em1SigmaPct).toBeCloseTo(30*Math.sqrt(7/365),10);
    const matched = buildUsOptionsIntelligenceSnapshot({ ...data, expiries:data.expiries.map(e => ({
      ...e, volAnalyticsExpiry:{ ...e.volAnalyticsExpiry, daysToExpiry:7 },
    })) });
    expect(matched.volatility.termStructureTop6[0]?.em1SigmaPct).toBe(99);
    expect(delayed[1]?.event?.status).toBe('EVENT_INVERSION');
  });

  it('selects the embedded vintage when the cache was updated after valuation, without requests', async () => {
    const spec: string = '../web/src/components/options/export/usOptionsSnapshotCollector.js';
    const { collectSnapshotData } = await import(/* @vite-ignore */ spec) as {
      collectSnapshotData: (req: unknown, signal: AbortSignal, deps: unknown) => Promise<RawUsOptionsSnapshotInput>;
    };
    const input = await collectSnapshotData(request,new AbortController().signal,{
      getMarketSnapshot:()=>({ usSnapshotsBySymbol:{ SPY:snapshot }, usVolSurfaceBySymbol:{},
        optionsCatalystsStatusBySymbol:{ SPY:'READY' },
        optionsCatalystsBySymbol:{ SPY:{ ...publication, asOfUtcSec:cut+1, macroEvents:[] } } }),
      getOptionsSlice:()=>({ options:{ asOfUtcSec:cut+120, expiries:[] } }), getAtomicQuote:()=>null, nowMs:()=>capture*1000,
      getBarsEntry:()=>({ response:{ asOfUtcSec:cut, bars:[], overlays:{ sessionVwapSupported:false } } }),
    });
    expect(input.additionalRequestsCount).toBe(0);
    expect(input.usSnapshot.catalysts?.asOfUtcSec).toBe(cut);
    const exported = buildUsOptionsIntelligenceSnapshot(input);
    expect(exported.volatility.termStructureTop6.at(-1)?.event).toEqual(eventVol(base));
  });
});
