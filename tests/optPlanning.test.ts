import { readFileSync } from 'node:fs';
import { computeActiveExpirySkewAndIvRegime } from '../src/core/options/volMetrics.js';
import { describe, expect, it } from 'vitest';
import {
  atmIv, computeBuilderAnalytics, createBuilderPayoff, entryFee, evaluate, expectedPnl, extrinsicValue,
  makeMarket, nearTarget, planningUtility, pricingDays, rankStrategies, residualIv,
  type BuilderLeg, type OptionMarketSnapshot, type Strategy,
} from '../src/core/options/planningEngine.js';

type Session = { asOf: number; days: number };
type Reference = { regular: Session; early: Session } & Record<
  'forward' | 'cal' | 'diagonal' | 'buy' | 'sell' | 'ar' | 'ev' | 'pop' | 'risk' | 'utility' |
  'price' | 'atm' | 'theta' | 'move' | 'stress' | 'extrinsic' | 'calendarEv' | 'skew', number>;
const ref = JSON.parse(readFileSync('fixtures/opt_planning_reference.json', 'utf8')) as Reference;
const check = (actual: number, expected: number) => { expect(Math.abs(actual-expected)).toBeLessThanOrEqual(1e-9); };
const statePath = '../web/src/components/options/optionsEngineState';
const chainPath = '../web/src/components/options/optionsDerived';
const { createMarketSnapshot } = await import(/* @vite-ignore */ statePath) as { createMarketSnapshot: (data: object, days: number) => OptionMarketSnapshot };
const { buildEnrichedChainForExpiry } = await import(/* @vite-ignore */ chainPath) as { buildEnrichedChainForExpiry: (data: object) => { rows: [{callTheoreticalPrice: number}] } };
const asOf = ref.regular.asOf;
const contract = { expiryCode: 'F', symbol: 'A', contractType: 'call', strike: 100, bid: 1.95, ask: 2,
  contractMultiplier: 10, iv: .27, delta: null, thetaDaily: 0 };
const expiry = { expiryCode: 'F', days: 30, calls: [contract,
  { ...contract, strike: 105, bid: 1, ask: 1.6 }], puts: [] };
const source = { underlying: 'SPX', market: 'US', spot: 100, dividendYield: 0, continuousRate: 0,
  lotSize: 25, asOfUtcSec: asOf, expiries: [expiry], termStructure: [{ days: 30, atm: .2, label: 'F' }] };
const snapshot: OptionMarketSnapshot = createMarketSnapshot(source, ref.regular.days);
const m = makeMarket('SPX', 100, 30, 0, 'F', 'F', [1,95,100,105,250], 'US', asOf, snapshot);
const single: Strategy = { id: 'a', name: 'a', desc: '', family: 'Comprada',
  legs: [{type: 'C', side: 1, ratio: 1, K: 100}] };
const leg: BuilderLeg = { id: 'a', type: 'Call', side: 'Compra', strike: 100, qty: 1,
  premium: 2, iv: 20, multiplier: 10, delta: NaN, theta: NaN };

describe('OPT-CORE-4', () => {
  it('isolates snapshot history from the smile and other markets', () => {
    expect(snapshot.historicalIvSamples).toEqual([]);
    const other = createMarketSnapshot({ ...source, termStructure: [], historicalIvSamples: [.4, NaN] }, 0);
    expect(other.historicalIvSamples).toEqual([.4]);
    expect(atmIv(30, other)).toBeNaN();
    expect(atmIv(30, snapshot)).toBe(.2);
    expect(nearTarget(m,100).strikes).toEqual([95,100,105]);
  });
  it('uses actual hours to the bell, including shortened sessions', () => {
    for (const c of [ref.regular,ref.early]) {
      check(pricingDays(0,c.asOf,'US'),c.days);
      expect(pricingDays(0,c.asOf+c.days*86400,'US')).toBe(0);
    }
    expect(pricingDays(0,asOf*1000,'US')).toBeNaN();
    const a = computeBuilderAnalytics([leg],100,0,0,0,100,ref.regular.days,[],ref.regular.days,
      { snapshot, atmIvDec:.2, dividendYield:0 });
    check(a.expectedMoveAbs,ref.move);
    check(a.theta.global,ref.theta*10);
    const b = computeBuilderAnalytics([leg],100.25,30,0,0,100,30,[],0,{ snapshot, atmIvDec:.2 });
    check(b.stressRows[6]?.projSpot ?? NaN,ref.stress);
  });
  it('brackets both 25-delta wings from a fractional day', () => {
    const regime = computeActiveExpirySkewAndIvRegime({
      spot:100, rate:0, dividendYield:0, timeToExpiryYears: pricingDays(0, asOf, 'US') / 365,
      contracts:[
        { strike:99, contractType:'put', iv:.25, delta:null },
        { strike:100, contractType:'put', iv:.25, delta:null },
        { strike:100, contractType:'call', iv:.2, delta:null },
        { strike:101, contractType:'call', iv:.2, delta:null },
      ],
    });
    check(regime.rr25Pts ?? NaN,ref.skew);
  });
  it('prices own IV first and reprices the extrinsic at live spot', () => {
    const price = (iv: number, q: number) => buildEnrichedChainForExpiry({
      exp: { id:'F', daysToExpiry:0, atmIV:30, rows:[{strike:100, callIV:iv, callTicker:'A'}] },
      rawExpiry: { ...expiry, calls:[contract] }, liveOptions:{ ...source, dividendYield:q },
      spot:100, rateDec:0, holdingsBySymbol:new Map(), marketStateLabel:''
    }).rows[0].callTheoreticalPrice;
    check(price(20,0),ref.price);
    check(price(NaN,0),ref.atm);
    expect(price(20,NaN)).toBeNaN();
    check(extrinsicValue(2,3,1.25),ref.extrinsic);
    expect(extrinsicValue(2,3,5)).toBe(0);
    expect(extrinsicValue(3,2,0)).toBeNaN();
  });
  it('prices residual variance for calendars and diagonals', () => {
    check(residualIv(30,90,.2,.3),ref.forward);
    expect(residualIv(30,90,.8,.1)).toBeNaN();
    for (const [strike, value] of [[100,ref.cal],[105,ref.diagonal]] as const) {
      const legs = Object.freeze([{ ...leg, side:'Venta' as const }, { ...leg, days:90, strike, iv:30 }]);
      const p = createBuilderPayoff(legs,30,0,0,0,'EUROPEAN',snapshot,.2);
      check(p.pnlAtDaysLeft(100,0),10*value-ref.buy-ref.sell);
    }
  });
  it('integrates a calendar with a distinct front IV and detects unbounded tails', () => {
    const far = { ...expiry, expiryCode:'L', days:90, calls:[{ ...contract, expiryCode:'L', iv:.3 }] };
    const snap = createMarketSnapshot({ ...source, expiries:[expiry,far] },0);
    const cal: Strategy = { ...single, legs:[
      { side:-1, type:'C', K:100, ratio:1 },
      { side:1, type:'C', K:100, ratio:1, expiryCode:'L', days:90 },
    ] };
    const market = { ...m, snapshot:snap };
    const ev = evaluate(market,cal,100);
    check(expectedPnl(market,ev),ref.calendarEv);
    expect(evaluate({ ...market, dividendYield:.001 },cal,100).maxLoss).toBeNull();
  });
  it('uses actual units, per-contract US fees and local VAT', () => {
    check(entryFee('US',asOf,false,true,1,2,10),ref.buy);
    check(entryFee('US',asOf,false,false,1,2,10),ref.sell);
    check(entryFee('AR',asOf,false,false,1,2,10),ref.ar);
    const ev = evaluate(m,single,100);
    check(ev.maxLoss ?? NaN,ref.risk);
    check(ev.pop,ref.pop);
    check(expectedPnl(m,ev),ref.ev);
    check(planningUtility(ev.pop,ref.ev,ref.risk,.55),ref.utility);
    expect(planningUtility(.4,1,0,.5)).toBeNaN();
  });
  it('keeps the 61st eligible, resolves ties, rejects the illiquid wing and enforces the cap', () => {
    const wing: Strategy = { ...single, id:'0', legs:[...single.legs,{ K:105, type:'C', ratio:1, side:-1 }] };
    const pool = [...Array.from({ length:60 },(_,i) => ({ ...single, id:'z'+String(i) })), single, wing];
    const rank = (list: Strategy[]) => rankStrategies(m,list,100,55,'sin tope').map(e => e.strategy.id);
    const ids = rank(pool);
    expect(ids).toHaveLength(61);
    expect(ids[0]).toBe('a');
    expect(rank([...pool].reverse())).toEqual(ids);
    expect(rankStrategies(m,pool,100,100,'20')).toEqual([]);
    expect(rankStrategies(m,[single],100,0,'20,04')).toHaveLength(1);
  });
});
