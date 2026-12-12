import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildFlowDistribution, type FlowChainRow } from '../web/src/components/options/flowDistribution.js';
import type { UsStrikeExposureDto } from '../web/src/data/liveTypes.js';

const fixture = readFileSync('fixtures/flow_distribution.json');
const oracle = JSON.parse(fixture.toString('utf8')) as Record<string, unknown>;

const missing: FlowChainRow = {
  strike: 100, callVolumeLots: NaN, putVolumeLots: NaN, callOpenInterest: NaN, putOpenInterest: NaN,
  callDelta: NaN, putDelta: NaN, callLast: NaN, putLast: NaN,
  callBid: NaN, putBid: NaN, callAsk: NaN, putAsk: NaN,
};
const both: FlowChainRow = {
  ...missing, callLast: 1, putLast: 1, callVolumeLots: 23, putVolumeLots: 20,
  callOpenInterest: 0, putOpenInterest: 2, callDelta: 0.5, putDelta: -0.5,
};
// Deliberately different from the chain. OI and volume do not belong to the exposure overlay.
const exposure: UsStrikeExposureDto = {
  strike: 100, callVolume: 888, putVolume: 999, callOi: 567, putOi: 432,
  callGex: 140, putGex: -72, netGex: 68, vex: null, netVannaExposure: -19.5, cex: 0,
};

const books: Record<string, Parameters<typeof buildFlowDistribution>> = {
  full: [[
    { ...missing, strike: 104.75, callVolumeLots: 1, putVolumeLots: 8,
      callOpenInterest: 15, putOpenInterest: 28, callDelta: .2, putDelta: -.8,
      callAsk: .625, putBid: 6, putAsk: 7 },
    { ...missing, strike: 95.25, callVolumeLots: 3, putVolumeLots: 7,
      callOpenInterest: 0, putOpenInterest: 11, callDelta: .8, putDelta: -.2,
      callLast: 6.25, callBid: 6, callAsk: 6.4, putBid: 1, putAsk: 1.4 },
    { ...missing, strike: 100, callVolumeLots: 10, putVolumeLots: 2,
      callOpenInterest: 21, putOpenInterest: 4, callDelta: .55, putDelta: -.45,
      callBid: 2.45, putLast: 3 },
  ], [
    exposure,
    { ...exposure, strike: 95.25, callGex: 155, putGex: -475, netGex: -320, vex: 17, cex: -21 },
    { ...exposure, strike: 104.7501, callGex: 100000, netGex: 99928 },
  ], 97.625, 100, 100],
  partial: [[
    { ...missing, strike: 90, callVolumeLots: 5, putOpenInterest: 7, callDelta: .7, callLast: 4.60 },
    { ...missing, strike: 110, callVolumeLots: 0, putVolumeLots: 2, callOpenInterest: -5,
      putOpenInterest: 0, putBid: 4, putAsk: 2 },
  ], [
    { ...exposure, strike: 90, callGex: 0, putGex: null, netGex: null, vex: NaN,
      cex: null, netCharmExposure: -50 },
  ], 120, 60, 10],
  tie: [[both, { ...both, strike: 90, callOpenInterest: 1, putOpenInterest: 1 }], [], 85, 85, 1],
  zero: [[{ ...missing, strike: 95, callVolumeLots: 0, putVolumeLots: 0, callOpenInterest: 0,
    putOpenInterest: 0 }], [{ ...exposure, strike: 95, callGex: 0, putGex: 0, netGex: 0, vex: 0 }], NaN, NaN, 100],
  invalidMultiplier: [[{ ...both, strike: 95, callVolumeLots: 4, putVolumeLots: 1,
    callOpenInterest: 2, putOpenInterest: 1 }], [], 100, -5, NaN],
  onlyPuts: [[{ ...both, callVolumeLots: 0, putVolumeLots: 3, callOpenInterest: 2,
    putOpenInterest: 0 }], [], 100, 102, 100],
  missing: [[{ ...missing, callVolumeLots: -1, putVolumeLots: Infinity, callOpenInterest: -1,
    putOpenInterest: Infinity }, { ...both, strike: NaN }, { ...both, strike: 0 }], [], 0, Infinity, 100],
  empty: [[], [exposure], 100, 102, 100],
};

// Match every field including all zeroes and absent observations, without JSON coercion of NaN.
function compare(actual: unknown, expected: unknown, path: string): void {
  if (expected === null) {
    expect(actual, path).toBeNaN();
  } else if (typeof expected === 'number') {
    expect(typeof actual, path).toBe('number');
    expect(Math.abs(Number(actual) - expected), path).toBeLessThanOrEqual(1e-9);
  } else if (typeof expected === 'object') {
    expect(Array.isArray(actual), path).toBe(Array.isArray(expected));
    if (!actual || typeof actual !== 'object') throw new Error('Missing ' + path);
    expect(Object.keys(actual).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) {
      compare((actual as Record<string, unknown>)[key], value, path + '.' + key);
    }
  } else {
    expect(actual, path).toEqual(expected);
  }
}

describe('Flujo · distribución por base y cobertura', () => {
  it('reproduces the independent Decimal ledger and all coverage masks', () => {
    expect(execFileSync('python', ['tools/gen_flow_distribution.py', '--stdout'])).toEqual(fixture);
    expect(Object.keys(oracle).sort()).toEqual(Object.keys(books).sort());
  });

  it.each(Object.entries(books))('matches every observation of %s without mutating inputs', (key, args) => {
    const [chain, exposures, spot, flip, multiplier] = args;
    chain.forEach(row => Object.freeze(row));
    exposures.forEach(row => Object.freeze(row));
    const result = buildFlowDistribution(Object.freeze(chain), Object.freeze(exposures), spot, flip, multiplier);
    compare(result, oracle[key], key);
  });
});
