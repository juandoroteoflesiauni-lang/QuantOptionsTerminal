import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { definedTimeSpread, evaluateDefinedRisk } from '../src/core/execution/riskGate.js';
import { groupOptionPositions } from '../src/core/execution/positionGrouper.js';
import { snapshotQuantFields } from '../src/core/options/usOptionsIntelligenceExport.js';
import type { RawUsOptionsSnapshotInput } from '../src/core/options/usOptionsIntelligenceExportTypes.js';
import { usHistoricalSession } from '../src/core/usHistorical.js';
import { brokenWingStrike, chainHoldings, createBridgeLegs, greekSummary, independentZone, portfolioGreeks,
  portfolioLots, protectionScore, protectionSummary, ruleDraft, suggestOco, validateRuleDraft,
  type ProtectionContext } from '../web/src/components/execution/alpacaExecViewModel.js';
import type { ArOptionsResponse } from '../web/src/data/liveTypes.js';

const ref = JSON.parse(readFileSync('fixtures/opt_bridge6_reference.json','utf8')) as {
  calendar: number; diagonal: number; current: number[]; combined: number[]; bonus: number; distance: number; touch: [number,number];
};
const short = { side: 'sell', symbol: 'SPY250117C00105000', ratioQty: 1 } as const;
const long = { side: 'buy', symbol: 'SPY250221C00110000', ratioQty: 1 } as const;
const calendar = { ...long, symbol: 'SPY250221C00105000' };
const base = { action: 'OPEN', qty: 1, todayEt: '2025-01-02', priceType: 'DEBIT', limitPriceAbsMicros: 1350000n,
  openPositionsBySymbol: new Map<string,number>(), buyingPowerMicros: 10000000000n,
  equityMicros: 10000000000n, maxRiskPerTradePct: '10' } as const;
const f = { value: .0004, staleness_flag: false, model_version: 'v2-2/Pool_C_C_ORATS_FULL_CLEAN' };
const ctx: ProtectionContext = { spot: 100, atr: 4, zones: [104.4], avwap: [104.6], callWall: 115, putWall: 95,
  forecasts: { status: 'VALID', h2: f, h5: f } as unknown as ProtectionContext['forecasts'] };
const close = (actual: number, expected: number) => { expect(Math.abs(actual-expected)).toBeLessThanOrEqual(1e-9); };

describe('OPT-BRIDGE-6', () => {
  it('bridges OCC across expirations with an explicit risk opt-in and conservative loss', () => {
    for (const [wing, kind, loss] of [[calendar,'CALENDAR',ref.calendar],[long,'DIAGONAL',ref.diagonal]] as const) {
      const prepared = createBridgeLegs('SPY', [
        { strike: 105, optionType: 'C', expiration: '2025-01-17', qty: 1, side: 'sell' },
        { strike: kind === 'DIAGONAL' ? 110 : 105, optionType: 'C', expiration: '2025-02-21', qty: 1, side: 'buy' },
      ]);
      expect(prepared?.legs).toEqual([short,wing]);
      const legs = [short,wing];
      expect(definedTimeSpread(legs)).toBe(kind);
      expect(evaluateDefinedRisk({ ...base, legs })).toMatchObject({ ok: false });
      expect(evaluateDefinedRisk({ ...base, legs, timeSpread: kind })).toMatchObject({ ok: true,
        payoff: { maxLossMicros: BigInt(loss)*1000000n, profitIndeterminate: true, breakevens: [] } });
      expect(evaluateDefinedRisk({ ...base, legs, timeSpread: kind, maxRiskPerTradePct: '1' })).toMatchObject({ ok: false });
    }
    for (const invalid of [{ ...long, ratioQty: 0 }, { ...long, symbol: 'SPY250103C00110000' },
      { ...long, symbol: 'SPY250221P00110000' }, { ...long, symbol: 'QQQ250221C00110000' }]) {
      expect(definedTimeSpread([short,invalid])).toBeNull();
    }
    expect(definedTimeSpread([{ ...short, ratioQty: 2 },long])).toBeNull();
    expect(evaluateDefinedRisk({ ...base, legs: [short,{ ...long, ratioQty: 2 }], timeSpread: 'DIAGONAL' }))
      .toMatchObject({ ok: true, payoff: { maxProfitMicros: null, profitIndeterminate: false } });
  });

  it('checks every residual expiry when two combos share a short', () => {
    const exit = { ...base, strategyId: 'A', action: 'CLOSE', timeSpread: 'CALENDAR',
      legs: [{ ...short, side: 'buy' }, { ...calendar, side: 'sell' }] } as const;
    const held = new Map([[short.symbol,-2],[calendar.symbol,1],[long.symbol,1]]);
    expect(evaluateDefinedRisk({ ...exit, openPositionsBySymbol: held }).ok).toBe(true);
    held.delete(long.symbol);
    expect(evaluateDefinedRisk({ ...exit, openPositionsBySymbol: held }).ok).toBe(false);
  });

  it('reconciles ledger lots plus residuals and shares without double counting or missing-quote zeros', () => {
    const grouped = groupOptionPositions([
      { assetClass: 'us_option', symbol: short.symbol, signedQty: -2, averageEntryPrice: null },
      { assetClass: 'us_option', symbol: long.symbol, signedQty: 3, averageEntryPrice: null },
      { assetClass: 'us_equity', symbol: 'SPY', signedQty: '20', averageEntryPrice: null },
    ], [{ strategyId: 'A', strategyType: 'CUSTOM_DEFINED', openQty: 2, legs: [long,short], entryNetPriceSigned: null }]);
    expect(grouped.combos[0]).toMatchObject({ expiration: '2025-01-17', source: 'LEDGER' });
    const lots = portfolioLots({ ...grouped, env: 'PAPER' }, 'SPY');
    const contracts = [{ symbol: 'O:'+short.symbol, delta: .4, gamma: .03, thetaDaily: -.05, vegaPer1Pct: .2 },
      { symbol: long.symbol, delta: .3, gamma: .02, thetaDaily: -.03, vegaPer1Pct: .25 }];
    const options = { expiries: [{ calls: contracts, puts: [] }], lotSize: 100 } as unknown as ArOptionsResponse;
    expect(chainHoldings(lots,options).get('O:'+short.symbol)).toBe(-2);
    expect(chainHoldings(null,options).get(long.symbol)).toBeNaN();
    const g = portfolioGreeks('SPY',options,lots,[{symbol: short.symbol, quantity:-1},{symbol: long.symbol, quantity:1}]);
    for (const key of ['current','combined'] as const) Object.values(g[key]).forEach((v,i) => { close(v,ref[key][i] ?? NaN); });
    expect(greekSummary(portfolioGreeks('SPY',undefined,lots,[]).current)).toContain('Δ —');
  });

  it('suggests only actual levels and passes a disabled short-strike draft through rule validation', () => {
    const items = suggestOco([short,long], { spot:'100', zeroGamma:'99', callWall:'108', putWall:'92',
      gammaRegime:null, sma200_1h:null, dr1VrpSpreadPts:null, v22VrpRegime:null, v22Sigma2dPct:null });
    expect(items.map(x=>x.anchor)).toEqual(['ZERO_GAMMA','CALL_WALL','PUT_WALL','SHORT_STRIKE']);
    const item = items[3];
    if (!item) throw Error('missing short');
    expect(validateRuleDraft({ ...ruleDraft('A'), ...item, structuralEnabled:true, enabled:false }, 0))
      .toMatchObject({ ok:true, fields:{enabled:false, structural:{anchor:'SHORT_STRIKE',direction:'ABOVE',level:'105.00'}} });
    expect(suggestOco([long],null)).toEqual([]);
  });

  it('nets legs, protects only covered OTM shorts and keeps strict ATR and forecast boundaries', () => {
    const sold = { strike:105, contractType:'call', quantity:-1 } as const;
    const bought = { ...sold, quantity:1, strike:110 };
    const legs = [sold,bought];
    const result = protectionScore(legs,ctx);
    close(result.bonus,ref.bonus);
    close(result.details[0]?.distanceAtr ?? NaN,ref.distance);
    close(result.details[0]?.h2 ?? NaN,ref.touch[0]);
    close(result.details[0]?.h5 ?? NaN,ref.touch[1]);
    expect(protectionSummary(result,true)).toContain('BGK_ZERO');
    expect(protectionSummary(result,false)).not.toContain('BGK_ZERO');
    expect(protectionScore(legs,{ ...ctx, zones:[104], avwap:[104] }).bonus).toBe(0);
    expect(protectionScore(legs,{ ...ctx, zones:[105.1] }).bonus).toBe(0);
    expect(protectionScore([sold],ctx).bonus).toBe(0);
    expect(protectionScore([...legs,{...sold,quantity:1}],ctx).details).toEqual([]);
    expect(protectionScore(legs,{...ctx,atr:NaN,forecasts:null}).details[0]?.h2).toBeNaN();
    expect(independentZone(['f3_tactical_avwap','f4b_call_wall'])).toBe(false);
    expect(independentZone(['f3_session_high'])).toBe(true);
  });

  it('selects real asymmetric wings in either direction and validates the 1x2x1 order', () => {
    expect(brokenWingStrike(true,100,105,[110,113,103])).toBe(113);
    expect(brokenWingStrike(false,110,105,[100,98,111])).toBe(98);
    expect(brokenWingStrike(true,100,105,[110])).toBeNaN();
    const legs = [{ ...long,symbol:'SPY250117C00100000' },{...short,ratioQty:2},{ ...long,symbol:'SPY250117C00113000' }];
    expect(evaluateDefinedRisk({...base, legs})).toMatchObject({ok:true,payoff:{maxLossMicros:435000000n}});
  });

  it('exports SVI and conditional FHS masses only with a complete daily session history', () => {
    const days = Array.from({length:65},(_,i)=>usHistoricalSession(Date.UTC(2025,0,2+i,16)/1000))
      .filter(d => d !== null);
    const asOf = days.at(-1)?.close ?? NaN;
    const forecast = { ...f, as_of_utc:asOf };
    const bars = days.map((d,i)=>({time:d.open,open:100,high:110,low:95,close:100+i/10,volume:1}));
    const raw = { request:{}, capturedAtUtcSec:asOf, dailyBars:bars, usSnapshot:{ v22PromotedVolatility:{
      status:'VALID',h2:forecast,h5:forecast } }, expiries:[{ expirationDate:'2025-04-17',
      expiryUtcSec:asOf+30*86400,volSlice:{rate:0,dividendYield:0},contracts:[90,95,100,105,110].map(strike=>({
        expirationDate:'2025-04-17',strike,contractType:strike>=100?'call':'put',ownIv:.2 })) }] } as unknown as RawUsOptionsSnapshotInput;
    const fields = snapshotQuantFields(raw,100);
    close(fields.svi[0]?.params?.a ?? NaN,.04*30/365);
    for (const p of fields.conditionalPt) {
      close(p.binMass.reduce((a,b)=>a+b,0),1);
      close(p.horizonSigma,.02*Math.sqrt(p.horizon));
    }
    const midnight = bars.map(b=>({...b,time:Math.floor(b.time/86400)*86400}));
    expect(snapshotQuantFields({...raw,dailyBars:midnight},100).conditionalPt).toEqual(fields.conditionalPt);
    expect(snapshotQuantFields({...raw,dailyBars:bars.filter((_,i)=>i!==10)},100).conditionalPt[0]?.sampleSize).toBe(0);
  });
});
