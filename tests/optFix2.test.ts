import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { computeContractExposure, computeMaxPainStrike, classifyDealerGammaRegimeFromSummary } from '../src/core/options/exposure.js';
import { computeFlowAdjustedSignedGex, computeGexCharmPin } from '../src/core/options/pinTracker.js';
import { classifyOpraTradePrint, computeSignedOptionsOrderFlow, detectVolOiAnomaliesMad } from '../src/core/options/optionsOrderFlow.js';
import { extractRiskNeutralDistributionQ, analyzeEmpiricalDistributionP } from '../src/core/options/probabilisticDivergence.js';
import { buildSeparatedOtmSmile, computeDualBymaVsOpraSurface, computeParityAndSyntheticRatesByStrike } from '../src/core/options/volAnalyticsSuite.js';
import { buildVolSurface } from '../src/core/options/volSurface.js';
import { computeVerticalSpreadMetrics } from '../src/core/options/verticalSpreads.js';
import { optimizeOptionStructures, rankCreditStructures } from '../src/core/terminal/structureOptimizer.js';
import { evaluateTerminalConfluence } from '../src/core/terminal/confluenceOrchestrator.js';
import { evaluateMtfStructure } from '../src/core/microstructure/mtfStructure.js';

const ref = JSON.parse(readFileSync('fixtures/opt_fix2_reference.json', 'utf8')) as {
  exerciseAdvantage: number; flow: number; pin: number; forwardPin: number; vex: number; pain: number; flip: number; score: number;
  return: number; mass: number; forward: number; rr: number; dual: number; callEdge: number;
  putEdge: number; skewEdge: number; ratio: number; mtf: number[];
  US: number; AR: number; USPop: number; ARPop: number;
};
const check = (actual: number | undefined, expected: number): void => {
  expect(Math.abs((actual ?? Number.NaN) - expected)).toBeLessThanOrEqual(1e-9);
};
const now = 1_700_000_000;
const day = 86400;
const market = { spot: 100, rate: .05, dividendYield: .02, nowUtcSec: now, asOfUtcSec: now };
const call = Object.freeze({ strike: 100, expiryUtcSec: now + 5 * day, openInterest: 50000,
  contractType: 'call' as const, sharesPerContract: 100, iv: .2 });
const print = { ...call, price: .05, bid: 0, ask: .05, size: 1, timestampUtcSec: now, impliedVolatility: .2 };

it('isolates expiries and retains inverted calls and zero-bid ask sweeps', () => {
  expect(classifyOpraTradePrint(.05, 0, .05).aggressorSign).toBe(1);
  const later = { ...call, expiryUtcSec: now + 6 * day };
  const flow = computeSignedOptionsOrderFlow([{ ...print, ...later, size: 150000 }, print], market);
  expect(flow.byStrikeFlow.map(row => row.expiryUtcSec)).toEqual([call.expiryUtcSec, later.expiryUtcSec]);
  const rows = computeFlowAdjustedSignedGex([later, call], market, flow.byStrikeFlow).byStrike;
  check(rows[0]?.callEffectiveSign, ref.flow);
  expect(rows[1]?.callGexStatus).toBe('ZERO');
  expect(computeFlowAdjustedSignedGex([later], market, flow.byStrikeFlow,
    { maxFlowWeight: 1 }).byStrike[0]?.callGexStatus).toBe('INVERTED');
});

it('selects a positive local peak, never an intervening repulsor', () => {
  const put = { ...call, contractType: 'put' as const, openInterest: 1e6 };
  expect(computeGexCharmPin([put], market).gexCharmPinStrike).toBeNaN();
  const rows = [{ ...call, strike: 99 }, put, { ...call, strike: 102 }];
  check(computeGexCharmPin(rows.map(c => ({ ...c, model: 'black76', forward: 102 })), market,
    { charmWeight: 0 }).gexCharmPinStrike, ref.forwardPin);
  for (const model of ['bsm', 'american', 'black76'] as const) {
    check(computeGexCharmPin(rows.map(c => ({ ...c, model, forward: 100 })), market,
      { charmWeight: 0 }).gexCharmPinStrike, ref.pin);
  }
});

it('weights vanna by tenor, max pain by deliverables and preserves nearest root', () => {
  const option = { ...call, expiryUtcSec: now + 90 * day, openInterest: 10 };
  check(computeContractExposure(option, market, { dealerPositionSignPreset: 'SINGLE_STOCK_MOMENTUM' }).vannaExposure, ref.vex);
  check(computeContractExposure(option, market, { dealerPositionSignPreset: 'INDEX_STANDARD' }).vannaExposure, -ref.vex);
  check(computeMaxPainStrike([{ ...option, strike: 90, sharesPerContract: 1 },
    { ...option, strike: 110, contractType: 'put', openInterest: 1 }]), ref.pain);
  expect(computeMaxPainStrike([option, { strike: 110, contractType: 'put', openInterest: 1 }])).toBeNaN();
  const summary = { spot: 100, netGex: 500, callWallStrike: 110, putWallStrike: 90,
    gammaFlipStatus: 'multiple_crossings' as const, gammaFlipSpot: 101 };
  check(classifyDealerGammaRegimeFromSummary(summary, { gammaFlipMultiRootPolicy: 'nearestSpot' }).zeroGammaSpot, ref.flip);
  expect(classifyDealerGammaRegimeFromSummary(summary, { gammaFlipMultiRootPolicy: 'nan' }).zeroGammaSpot).toBeNaN();
});

it('scores zero MAD using quartiles and flags an unscaled excess explicitly', () => {
  const detect = (ratios: number[]) => detectVolOiAnomaliesMad(ratios.map((ratio, i) => ({
    ...call, contractTicker: String(i), impliedVolatility: .2, dayVolume: ratio * call.openInterest,
  })), market);
  check(detect([1, 1, 1, 2, 10]).anomalies[0]?.madLogScore, ref.score);
  expect(detect([...Array<number>(12).fill(1), 10]).anomalies[0]?.madLogScore).toBeNaN();
});

it('uses three observed sessions and four calendar days of carry', () => {
  const bars = Array.from({ length: 10 }, (_, i) => ({
    time: now - (10 - i) * day, open: 99 + i, close: 100 + i,
  }));
  const p = analyzeEmpiricalDistributionP(bars, { ...market, horizonTradingSessions: 3,
    dteCalendar: 4, dailyRiskFreeRate: .05 / 252, minHistoryBars: 5 });
  expect(p.horizonSamplesCount).toBe(7);
  check(p.horizonLogReturns[0], ref.return);
});

it('integrates the returned Q density on an irregular truncated chain', () => {
  const nodes = [96, 98, 100, 101, 103].map(strike => ({ strike, iv: .2 }));
  const q = extractRiskNeutralDistributionQ({ ...market, timeToExpiry: 30 / 365, nodes });
  expect(q.rawArea).toBeLessThan(.995);
  expect(q.nodes.length).toBeGreaterThan(nodes.length);
  let mass = 0;
  let mean = 0;
  for (const [i, a] of q.nodes.entries()) {
    check(a.probAboveQ, 1 - mass);
    const b = q.nodes[i + 1];
    if (!b) continue;
    const dx = b.strike - a.strike;
    mass += dx * (a.densityQ + b.densityQ) / 2;
    mean += dx / 6 * (a.strike * a.densityQ + b.strike * b.densityQ
      + (a.strike + b.strike) * (a.densityQ + b.densityQ));
  }
  check(mass, ref.mass);
  check(mean, ref.forward);
  check(q.meanQ, ref.forward);
});

it('quotes put minus call and compares smiles at equal log-forward moneyness', () => {
  const smile = buildSeparatedOtmSmile({ ...market, timeToExpiryYears: 30 / 365, daysToExpiry: 30,
    contracts: [{ strike: 95, contractType: 'put', iv: .28, delta: -.25 },
      { strike: 105, contractType: 'call', iv: .23, delta: .25 }] });
  check(smile.riskReversal25DeltaPp, ref.rr);
  const dual = computeDualBymaVsOpraSurface({ arUnderlying: 'GGAL', adrTicker: 'GGAL',
    bymaSpotArs: 100, adrSpotUsd: 10, adrRatio: 10, cclImplicit: 100,
    bymaExpiryCode: 'A', bymaDays: 30, opraExpiryDate: 'B', opraDays: 30,
    bymaForward: 105, opraForward: 10, cclAnnualVolPct: 10, corrAdrCcl: 0,
    bymaCompositeOtmPoints: [-.1, .1].map(k => ({ moneynessPct: (1.05 * Math.exp(k) - 1) * 100, ivPct: 25 + 10 * k })),
    opraCompositeOtmPoints: [-.1, .1].map(k => ({ moneynessPct: Math.expm1(k) * 100, ivPct: 19 + 20 * k })),
  });
  check(dual.atmSpreadBymaVsOpraPp, ref.dual);
});

it('excludes positive early-exercise premium from the borrowing optimum', () => {
  expect(ref.exerciseAdvantage).toBeGreaterThan(0);
  const input = { spotMid: 100, rate: .1, daysToExpiry: 30, dividendYield: 0, benchmarkTeaPct: 10,
    pairs: [{ strike: 140, callBid: .01, callAsk: .02, callMid: .015, callIvPct: 20,
      putBid: 40, putAsk: 40.2, putMid: 40.1, putIvPct: 20 }] };
  expect(computeParityAndSyntheticRatesByStrike(input).bestTomadoraStrike).toBeNull();
  expect(computeParityAndSyntheticRatesByStrike({ ...input, putExerciseStyle: 'european' }).bestTomadoraStrike).toBe(140);
});

const puts = [{ strike: 90, bid: .7, ask: .8, iv: .28 }, { strike: 95, bid: 1.9, ask: 2, iv: .23 }]
  .map(c => ({ ...c, contractType: 'put' as const, delta: -.25 }));

it('integrates both debit directions and the strike skew', () => {
  const volSurface = buildVolSurface([{ timeToExpiry: 30 / 365, forward: ref.forward,
    quotes: [85, 90, 95, 100, 105, 110].map((strike, i) => ({ strike, bid: 1, ask: 1.1,
      openInterest: 100, contractType: strike <= 100 ? 'put' : 'call',
      iv: [.3, .28, .23, .2, .22, .24][i] ?? Number.NaN })) }]);
  const base = { side: 'CALL' as const, spot: 100, daysToExpiry: 30, rateDec: .05, dividendYield: .02,
    atmIvDec: .2, longLeg: { strike: 100, bid: 2.4, ask: 2.5, last: 2.5 },
    shortLeg: { strike: 105, bid: 1, ask: 1.1, last: 1 } };
  check(computeVerticalSpreadMetrics(base).edgePct, ref.callEdge);
  check(computeVerticalSpreadMetrics({ ...base, volSurface }).edgePct, ref.skewEdge);
  check(computeVerticalSpreadMetrics({ ...base, volSurface, side: 'PUT',
    longLeg: { ...base.longLeg, strike: 95 }, shortLeg: { ...base.shortLeg, strike: 90 } }).edgePct, ref.putEdge);
});

it('bounds a put ratio at zero and prices both credit markets with leg IVs', () => {
  const result = optimizeOptionStructures({ spot: 100, targetPrice: 90, direction: 'BEARISH',
    contracts: puts, dte: 30, lotSize: 100, terminalPrices: [80, 90, 100], empiricalProbs: [.2, .4, .4],
    feeRate: 0, vatRate: 0 });
  check(result.candidates.find(c => c.kind === 'PUT_RATIO_1X2')?.maxLoss, ref.ratio);
  for (const venue of ['US', 'AR'] as const) {
    const credit = rankCreditStructures({ ...market, market: venue, contracts: puts, daysToExpiry: 30, atmIv: .5 });
    check(credit.bestBullPut?.expectedValuePerShare, ref[venue]);
    check(credit.bestBullPut?.pop, venue === 'US' ? ref.USPop : ref.ARPop);
  }
});

it('reserves a quarter of the directional MTF score for execution', () => {
  const mtf = evaluateMtfStructure({ bars1d: [], bars4h: [], bars15m: [], bars5m: [] }, market);
  for (const [i, score] of ref.mtf.entries()) {
    const base = { ...mtf, executionTriggerActive: i === 1 };
    check(evaluateTerminalConfluence({ mtf: { ...base, effectiveMacroRegime: 'BULLISH_REGIME' } }).pillarMap.mtf.score, score);
    check(evaluateTerminalConfluence({ mtf: { ...base, effectiveMacroRegime: 'BEARISH_REGIME' } }).pillarMap.mtf.score, -score);
  }
});
