import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { greeksBsm, greeksBlack76, timeToExpiryYears } from '../src/core/options/blackScholes.js';
import { computeSyntheticImpliedRates } from '../src/core/options/syntheticRates.js';
import {
  greeksAmericanFiniteDiffOrAnalytical as american,
  gammaAmericanFiniteDiffOrAnalytical, priceAmericanBjerksund2002, solveImpliedVolAmerican,
} from '../src/core/options/american.js';
import {
  calendarDteEt_UtcSec, etExpiryUtcSecFromDate, expectedMoveSigma,
  hoursToCloseEt_UtcSec, todayEtDate_UtcSec,
} from '../src/core/options/zeroDteFixes.js';
import type { OptionGreeksResult } from '../src/core/options/types.js';

type Expected = Partial<OptionGreeksResult>;
const ref = JSON.parse(readFileSync('fixtures/opt_fix1_reference.json', 'utf8')) as {
  forwards: { t: number; forward: number; call: number; put: number }[];
  meshGamma: number;
  bsm: Expected; black: Expected; cash: Expected; put: Expected; continuation: Expected;
  dividends: { time: number; amount: number }[];
  times: [number, number, number, number, number];
  moves: [number, number, number];
};

function close(actual: number, expected: number): void {
  expect(Math.abs(actual - expected), String(actual) + ' vs ' + String(expected)).toBeLessThanOrEqual(1e-9);
}

function check(actual: OptionGreeksResult, expected: Expected): void {
  for (const key of Object.keys(expected) as (keyof OptionGreeksResult)[]) {
    const target = expected[key];
    if (target === undefined) throw new Error(key);
    close(actual[key], target);
  }
}

const put = Object.freeze({ spot: 100, strike: 100, volatility: .25, timeToExpiry: .5,
  rate: .04, dividendYield: -.02, contractType: 'put' as const });
const fd = { spotRelStep: .02, timeStep: .01, rateStep: .01, volRelStep: .2 };

it('recovers the carry forward even when annualization is blocked', () => {
  for (const c of ref.forwards) {
    const result = computeSyntheticImpliedRates({ spot: 102, riskFreeRate: .05, dividendYield: .02,
      timeToExpiry: c.t, pairs: [{ strike: 105, callMid: c.call, putMid: c.put }] });
    const node = result.strikes[0];
    if (node === undefined) throw new Error('missing strike');
    close(node.syntheticForward, c.forward);
    if (c.t < 3 / 365) expect(node.impliedRateContinuous).toBeNaN();
  }
});

it('matches independent density derivatives for BSM and Black-76', () => {
  for (const contractType of ['call', 'put'] as const) {
    const market = { strike: 97, timeToExpiry: .65, rate: .04, volatility: .27, contractType };
    check(greeksBsm({ ...market, spot: 103, dividendYield: .013 }), ref.bsm);
    check(greeksBlack76({ ...market, forward: 103 }), ref.black);
  }
});

it('uses the same CRR model for negative implied yield and all bumps', () => {
  close(priceAmericanBjerksund2002(put), Number(ref.put.price));
  check(american(put, fd), ref.put);
  close(american(put).gamma, ref.meshGamma);
  close(gammaAmericanFiniteDiffOrAnalytical(put), ref.meshGamma);
  close(solveImpliedVolAmerican({ ...put, marketPrice: Number(ref.put.price) }), put.volatility);
  close(gammaAmericanFiniteDiffOrAnalytical(put, fd), Number(ref.put.gamma));
  const invalid = american({ ...put, volatility: 1e-8 });
  expect(Object.isFrozen(invalid)).toBe(true);
  expect(Object.values(invalid).every(Number.isNaN)).toBe(true);
});

it('keeps the cash schedule fixed even on a zero-yield call', () => {
  const discreteDividends = Object.freeze(ref.dividends.map(d => Object.freeze(d)));
  const call = { ...put, dividendYield: 0, contractType: 'call' as const };
  check(american(call, { ...fd, steps: 12, discreteDividends }), ref.cash);
  check(american({ ...call, steps: 12, discreteDividends }, fd), ref.cash);
});

it('distinguishes exercise and discounted continuation in the lognormal tails', () => {
  const market = { ...put, spot: 600, strike: 580, volatility: .22, timeToExpiry: .0005,
    rate: .043, dividendYield: .012, contractType: 'call' as const };
  check(american(market), ref.continuation);
  check(american({ ...market, strike: 680, contractType: 'put' }),
    { price: 80, delta: -1, gamma: 0, theta: 0, charm: 0, rho: 0 });
});

it('resolves ET settlement, DST and one ACT/365 hour without accepting milliseconds', () => {
  const [spx, vix, pm, early, now] = ref.times;
  expect(etExpiryUtcSecFromDate('2025-01-17', { root: 'SPX' })).toBe(spx);
  expect(etExpiryUtcSecFromDate('2025-01-17', { settlementStyle: 'AM' })).toBe(spx);
  for (const root of ['VIX', 'VIXW']) {
    expect(etExpiryUtcSecFromDate('2025-04-16', { root })).toBe(vix);
    expect(etExpiryUtcSecFromDate('2025-04-16', { root, settlementStyle: 'PM' })).toBe(pm);
  }
  expect(etExpiryUtcSecFromDate('2025-04-16', { root: 'SPXW' })).toBe(pm);
  expect(etExpiryUtcSecFromDate('2025-07-03', { isEarlyClose: true })).toBe(early);
  expect(etExpiryUtcSecFromDate('2025-02-29')).toBeNaN();
  expect(calendarDteEt_UtcSec('2025-02-29', spx)).toBeNaN();
  expect(todayEtDate_UtcSec(now)).toBe('2025-04-16');
  expect(calendarDteEt_UtcSec('2025-04-17', now)).toBe(1);
  close(hoursToCloseEt_UtcSec(now), 5.35);
  for (const bad of [now * 1000, now + .5, NaN]) {
    expect(todayEtDate_UtcSec(bad)).toBeNull();
    expect(calendarDteEt_UtcSec('2025-04-17', bad)).toBeNaN();
    expect(hoursToCloseEt_UtcSec(bad)).toBeNaN();
  }
  close(expectedMoveSigma(100, .4, timeToExpiryYears(now, pm)), ref.moves[0]);
  close(expectedMoveSigma(100, .4, timeToExpiryYears(pm - 14400, pm)), ref.moves[1]);
  close(expectedMoveSigma(100, .4, 0), ref.moves[2]);
});

it('preserves the valid Greeks at the last cash payment', () => {
  for (const time of [.49995, .5]) {
    const input = { ...put, discreteDividends: [{ time, amount: 1 }] };
    const g = american(input);
    expect(Number.isFinite(g.price)).toBe(true);
    expect(Number.isFinite(g.delta)).toBe(true);
    for (const value of [g.theta, g.thetaDaily, g.charm, g.color]) {
      if (time === .5) expect(value).toBeNaN();
      else expect(Number.isFinite(value)).toBe(true);
    }
  }
});

it('does not expose an infinite third derivative on tiny underliers', () => {
  const input = { ...put, spot: 1e-160, strike: 1e-160, rate: 0, dividendYield: 0 };
  expect(greeksBsm(input).speed).toBeNaN();
});
