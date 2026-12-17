import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { aggregateSelected, butterflies, calendarPairs, contractExposure, draftCash, forecastScale,
  ratio, remainingSessions, wingIv } from '../src/core/options/usOptionsSnapshotAnalysis.js';
import type { ExportFlowSummaryBlock, ExportUsOptionsSnapshotRequest, RawExpiryInputBundle, SnapshotDraft,
  SnapshotExportResult, UnifiedContractCalcResult } from '../src/core/options/usOptionsIntelligenceExportTypes.js';
import { renderSnapshotPdf } from '../src/core/options/usOptionsSnapshotPdf.js';

const raw = readFileSync('fixtures/us_options_multi.json');
const ref = JSON.parse(raw.toString('utf8')) as {
  dates:string[]; tenors:number[]; theta:number[]; vol:number[]; strikes:number[]; sheets:number[][][];
  aggregate:Record<string,number>; pairs:{near:string; far:string; ivSpread:number; forwardPct:number; netTheta:number; thetaRatio:number}[];
  annual:number; sigma5:number; mid:number; conservative:number; gain:number; loss:number; be:number[];
  sessions:number[]; wing:number; thetaVega:number; contract:Record<string,number>;
};
const at = Date.parse('2026-01-06T16:00:00Z')/1000;
const expiry = (date:string) => Date.parse(date+'T21:00:00Z')/1000;
const near = (actual:unknown, expected: number | undefined) => {
  if (typeof actual !== 'number' || expected === undefined) throw new Error('Missing observation');
  expect(Math.abs(actual-expected)).toBeLessThanOrEqual(1e-9);
};
const quotes = [[6.1,6.3],[2.9,3.1],[0.9,1.1]];
const rows = ref.strikes.map((strike,i) => ({
  strike, contractType:'call', sharesPerContract:100, sharesPerContractKnown:true, validBook:true,
  bid:quotes[i]?.[0], ask:quotes[i]?.[1], mid:[6.2,3,1][i],
})) as UnifiedContractCalcResult[];
const draft:SnapshotDraft = {name:'Butterfly',legs:rows.map((r,i) => ({
  type:'Call', expiry:'2026-01-09', strike:r.strike, quantity:i===1?-2:1, bid:r.bid, ask:r.ask, multiplier:100,
})), maxProfit:ref.gain,maxLoss:ref.loss,breakevens:ref.be,greeks:{Theta:-5},unlimitedGain:false,unlimitedLoss:false};
const blocks = ref.sheets.map((sheet,i) => ({
  netDex:[10,-8,21][i],netVex:[7,1,-12][i],netCex:[-2,5,-1][i],netGex:sheet.reduce((n,r)=>n+Number(r[4])+Number(r[5]),0),
  allStrikes:sheet.map(([callOi,putOi,callVolume,putVolume,callGex,putGex],k) => ({
    strike:ref.strikes[k],callOi,putOi,callVolume,putVolume,callGex,putGex,
  })),
})) as unknown as ExportFlowSummaryBlock[];
const request:ExportUsOptionsSnapshotRequest = {ticker:'SPY',mode:'swing',format:'pdf',
  expirations:ref.dates,includeCharts:false,chainFilter:'FULL',includeInvalidBooks:true,drafts:[draft]};
const spec = '../web/src/components/options/export/usOptionsSnapshotCollector.js';
async function exporter() {
  return (await import(/* @vite-ignore */ spec) as {
    exportUsOptionsSnapshot: (r:ExportUsOptionsSnapshotRequest, signal:AbortSignal | undefined, deps:unknown,
      progress?:(s:string)=>void) => Promise<SnapshotExportResult>;
  }).exportUsOptionsSnapshot;
}

function memory(dates:string[], loaded:boolean) {
  const entries = dates.map((expirationDate,i) => ({expirationDate,loaded,expiryCode:expirationDate,
    expiryUtcSec:expiry(expirationDate),ivAtm:0.24, butterfly25:0.02, riskReversal25:0.04,
    butterflyArbitrageFree:true, calls:[],puts:[],days:ref.tenors[i]}));
  const h = {value:0.0004, uncertainty_band:[90,110],gauss_quantiles:[.05,.1,.25,.5,.75,.9,.95].map(probability =>
    ({probability,price:100,log_return:0})),bgk_zero_eod_p_touch:0.2,as_of_utc:at,model_version:'v2-2',
    staleness_flag:false,pit_lag_policy:'NEXT_SESSION_OPEN_T_LAG1',sample_quality_badge:'OK'};
  const snap = {status:'OK',symbol:'SPY',asOfUtcSec:at,marketContext:{unifiedQuotes:[{ticker:'SPY',price:100}]},
    v22PromotedVolatility:{h2:h,h5:h,status:'VALID',reasonCode:'OK',regimeLabel:'NEUTRAL'},
    optionsChain:{availableExpirations:entries},
    volSurfaceSummary:{
      slices:['2026-01-12','2026-01-13','2026-01-14','2026-01-15','2026-01-16'].map((expirationDate,i) =>
        ({expirationDate,ivAtm:0.2,timeToExpiryYears:(6+i)/365})),
      contracts:dates.flatMap(expirationDate => rows.map((r,i) => ({...r,ticker:'SPY', expirationDate,
        expiryUtcSec:expiry(expirationDate),openInterest:i===0?0:3,volume:0, ownIv:.22, ivSource:'OWN',
        delta:.1,thetaDaily:-1,vegaPer1Pct:2,gamma:.02,vanna:.15,charm:-.02,quoteQuality:i===1?'MISSING_BBO':'LIVE_VALID'}))),
    }};
  let active = 0, peak = 0;
  const fetchUsOptionExpiry = vi.fn(async (_ticker:string,date:string) => {
    active++;
    peak = Math.max(peak,active);
    await Promise.resolve();
    const entry = entries.find(e=>e.expirationDate===date);
    if (entry) entry.loaded=true;
    active--;
  });
  const deps = {nowMs:()=>at*1000,getMarketSnapshot:()=>({usSnapshotsBySymbol:{SPY:snap},usVolSurfaceBySymbol:{},
    optionsCatalystsBySymbol:{SPY:{}},optionsCatalystsStatusBySymbol:{SPY:'OK'}}),
    getOptionsSlice:()=>({options:{expiries:entries,lotSize:100,dividendYield:0,continuousRate:.04}}),
    getAtomicQuote:()=>null,getBarsEntry:()=>({response:{bars:[],asOfUtcSec:at,overlays:{sessionVwapSupported:false}}}),fetchUsOptionExpiry};
  return {deps,peak:()=>peak};
}

describe('Snapshot conjunto US',()=>{
  it('reproduce la referencia independiente y suma todos los strikes sin sustituir datos ausentes',()=>{
    expect(execFileSync('python',['tools/gen_us_options_multi.py','--stdout'])).toEqual(raw);
    const total = aggregateSelected(blocks,100);
    for (const [k,v] of Object.entries(ref.aggregate)) near(Reflect.get(total,k),v);
    expect(aggregateSelected([...blocks,{...blocks[0],netDex:NaN} as ExportFlowSummaryBlock],100).netDex).toBeNaN();
    const row = {strike:100,contractType:'call',sharesPerContract:100,openInterest:2,volume:1,
      delta:.5,gamma:.01,vanna:.25,charm:.0365};
    const exposure = (openInterest:number|null) => contractExposure([{...row,openInterest}] as unknown as RawExpiryInputBundle['contracts'],100);
    for (const [k,v] of Object.entries(ref.contract)) near(Reflect.get(exposure(2),k),v);
    expect(exposure(0).netGex).toBe(0);
    expect(exposure(null).netGex).toBeNaN();
  });
  it('valida todos los pares, ruedas, escala de varianza y ratios',()=>{
    const points = ref.dates.map((expirationDate,i)=>({expirationDate,timeYears:Number(ref.tenors[i])/365,
      ivAtmPct:Number(ref.vol[i]),atmTheta:Number(ref.theta[i])}));
    const pairs = calendarPairs([...points].reverse());
    expect(pairs).toHaveLength(3);
    ref.pairs.forEach(({near:short,far,...metrics},i)=>{
      const pair = pairs[i];
      if (!pair) throw new Error('Falta par');
      expect([pair.near,pair.far]).toEqual([short,far]);
      for (const [key,v] of Object.entries(metrics)) near(Reflect.get(pair,key),v);
    });
    expect(ref.dates.map(d=>remainingSessions(at,expiry(d)))).toEqual(ref.sessions);
    expect(remainingSessions(expiry('2026-01-09'),expiry('2026-01-12'))).toBe(1);
    near(forecastScale(.0004,252),ref.annual);
    near(forecastScale(.0004,5),ref.sigma5);
    near(ratio(-5,2),ref.thetaVega);
    expect(ratio(2,0)).toBeNaN();
    expect(forecastScale(null,5)).toBeNaN();
  });
  it('valúa las alas OTM y el payoff completo de una butterfly',()=>{
    near(wingIv([{strike:110,contractType:'call',delta:.05,ivPct:30},
      {strike:105,contractType:'call',delta:.15,ivPct:24}] as UnifiedContractCalcResult[],100,.1),ref.wing);
    const b=butterflies(rows,1,25)[0];
    near(b?.gain,ref.gain);near(b?.loss,ref.loss);near(b?.lower,ref.be[0]);near(b?.upper,ref.be[1]);
    near(draftCash(draft,true),ref.conservative);near(draftCash(draft,false),ref.mid);
    expect(butterflies(rows,6,25)).toEqual([]);
  });
  it('exporta 3, 27 y 45 DTE en memoria a MD y PDF sin solicitudes y respeta el filtro de libros',async()=>{
    const run = await exporter();
    const {deps}=memory(ref.dates,true);
    const result = await run(request,undefined,deps);
    expect(result.additionalRequestsCount).toBe(0);
    expect(deps.fetchUsOptionExpiry).not.toHaveBeenCalled();
    expect(result.dto.expiryComparison).toHaveLength(3);
    expect(result.dto.snapshot.volatility.termStructureTop6).toHaveLength(8);
    expect(result.dto.snapshot.forwards).toHaveLength(7);
    for (const date of ref.dates) expect(result.dto.chainsByExpiry[date]?.calls.included).toBe(3);
    for (const part of ['H=2D','H=5D','GAUSS','BGK_ZERO','Vanna','Charm','MISSING_BBO','Exposición agregada','BF25','Borrador','Forward IV','Ratio Theta']) expect(result.markdown).toContain(part);
    expect(result.markdown).not.toMatch(/\b(?:NaN|undefined|Infinity)\b/);
    expect(result.pdfBlob?.type).toBe('application/pdf');
    const pdf = new TextDecoder().decode(await result.pdfBlob?.arrayBuffer());
    expect(pdf.startsWith('%PDF-')).toBe(true);
    const table = ['### Cadena', '| Strike | Vanna |', '|---:|---:|', ...Array<string>(100).fill('| 100 | 0.012345 |')];
    const repeated = new TextDecoder().decode(renderSnapshotPdf(result.dto.snapshot,table.join('\n')));
    expect(repeated.match(/\(Strike\)/g)?.length).toBeGreaterThan(2);
    expect(repeated.match(/\(0\.012345\)/g)).toHaveLength(100);
    expect(pdf.endsWith('%%EOF\n')).toBe(true);
    expect(pdf).toBe(new TextDecoder().decode(renderSnapshotPdf(result.dto.snapshot,result.markdown)));
    expect(()=>renderSnapshotPdf(result.dto.snapshot,'Bearer abcdef1234567890xyz')).toThrow();
    const valid = await run({...request,includeInvalidBooks:false,format:'markdown'},undefined,deps);
    for (const date of ref.dates) expect(valid.dto.chainsByExpiry[date]?.calls.included).toBe(2);
    expect(valid.pdfBlob).toBeNull();
  });
  it('preserva el multiplicador ajustado y la fuente al adaptar la cadena puntual',async()=>{
    const adapter = '../web/src/data/expiryChainMerge.js';
    const {mapSerializedContractRowToArContract: map} = await import(/* @vite-ignore */ adapter) as {
      mapSerializedContractRowToArContract:(ticker:string,spot:number,row:object,dte:number)=>unknown;
    };
    expect(map('SPY',100,{...rows[0],sharesPerContract:50,ivSource:'PROVIDER',quoteSource:'OPRA'},3))
      .toMatchObject({contractMultiplier:50,ivSource:'PROVIDER',usQuoteSource:'OPRA'});
  });
  it('rechaza un lote si una fecha queda sin contratos aunque figure cargada',async()=>{
    const {deps}=memory(ref.dates,true);
    const snap = deps.getMarketSnapshot().usSnapshotsBySymbol.SPY;
    snap.volSurfaceSummary.contracts = snap.volSurfaceSummary.contracts.filter(r=>r.expirationDate!==ref.dates[1]);
    const run = await exporter();
    await expect(run(request,undefined,deps)).rejects.toThrow('2026-02-02');
  });
  it('mantiene 0DTE visible con breaker y señala un calendario invertido',async()=>{
    const run = await exporter();
    const expirations = ['2026-01-06',...ref.dates];
    const {deps} = memory(expirations,true);
    const result = await run({...request,expirations,format:'markdown'},undefined,deps);
    expect(result.dto.spreadsByExpiry['2026-01-06']?.enabled).toBe(false);
    expect(result.markdown).toContain('Alerta 0DTE');
    expect(result.dto.snapshot.volatility.byExpiry['2026-01-06']?.qAndP.comparableHorizon).toBe(false);
    const pair = calendarPairs([{timeYears:.1,expirationDate:'A',ivAtmPct:60,atmTheta:0},
      {timeYears:.2,expirationDate:'B',ivAtmPct:20,atmTheta:-1}])[0];
    expect(pair?.status).toBe('CALENDAR_ARB');
    expect(pair?.forwardPct).toBeNaN();
    expect(pair?.thetaRatio).toBeNaN();
  });
  it('cancela antes del siguiente lote sin publicar resultados parciales',async()=>{
    const run = await exporter();
    const expirations = [...ref.dates,'2026-03-20'];
    const {deps}=memory(expirations,false);
    const controller=new AbortController();
    const job=run({...request,expirations},controller.signal,deps);
    controller.abort();
    await expect(job).rejects.toMatchObject({name:'AbortError'});
    expect(deps.fetchUsOptionExpiry).toHaveBeenCalledTimes(3);
  });
  it('hidrata lotes de tres con progreso, sin repetir fechas',async()=>{
    const dates = [...ref.dates,'2026-03-20','2026-04-17'];
    const {deps,peak}=memory(dates,false);
    const progress = vi.fn();
    const run=await exporter();
    const result=await run({...request,expirations:[...dates,...ref.dates],format:'markdown'},undefined,deps,progress);
    expect(peak()).toBe(3);
    expect(result.additionalRequestsCount).toBe(5);
    expect(progress).toHaveBeenCalledTimes(5);
    expect(result.dto.snapshot.pairs).toHaveLength(10);
  });
});
