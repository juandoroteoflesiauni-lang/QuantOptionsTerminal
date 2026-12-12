import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { chainSideMeasures, chainWindow, percentOfSpot, type ChainBand } from '../web/src/components/options/chainReading.js';

const fixture = readFileSync('fixtures/chain_reading.json');
const oracle = JSON.parse(fixture.toString('utf8')) as {
  strikes: number[];
  ratios: (number | null)[];
  windows: Record<string, [number[], number | null, boolean]>;
  sides: Record<string, [number | null, number | null]>;
};

function compare(actual: number, expected: number | null) {
  if (expected === null) expect(actual).toBeNaN();
  else expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9);
}

const windows: Record<string, [number, number, ChainBand, number[]?]> = {
  all: [100, 5, null], one: [100, 5, 1], oneHalf: [100, 5, 1.5], two: [100, 5, 2],
  emptyBand: [100, 1, 1], unknownWidth: [103, NaN, 2], unknownSpot: [NaN, 5, 1],
  zeroSpot: [0, 5, 1], invalidBases: [100, 0, 1, [NaN, 0, -5, 105]], emptyChain: [100, 5, 2, []],
};
const sides: Record<string, Parameters<typeof chainSideMeasures>> = {
  callITM: ['Call', 114.25, 100, 5, 3], putITM: ['Put', 100, 105.75, 3, 7],
  putOTM: ['Put', 120, 100, 0, 7], callOTM: ['Call', 90, 110, 2, 2],
  zeroOi: ['Call', 90, 90, 2, 0], missingLots: ['Put', 90, 100, NaN, 30],
  invalidOi: ['Call', 110, 100, 2, Infinity], negativeLots: ['Call', 80, 100, -1, 3],
  unknownSpot: ['Put', NaN, 100, 1, 4], invalidStrike: ['Call', 100, 0, 4, 2],
};

describe('Cadena · filtro por banda, ATM y lectura por lado', () => {
  it('reproduces the independent interval and settlement ledger byte for byte', () => {
    expect(execFileSync('python', ['tools/gen_chain_reading.py', '--stdout'])).toEqual(fixture);
    expect(Object.keys(windows)).toEqual(Object.keys(oracle.windows));
    expect(Object.keys(sides)).toEqual(Object.keys(oracle.sides));
  });

  it.each(Object.entries(windows))('preserves order, identity, boundaries and ATM in %s', (key, input) => {
    const [spot, sigma, band, strikes = oracle.strikes] = input;
    const rows = Object.freeze(strikes.map((strike, index) => Object.freeze({ index, row: Object.freeze({ strike }) })));
    const result = chainWindow(rows, spot, sigma, band);
    const expected = oracle.windows[key];
    if (!expected) throw new Error(key);
    expect(result.visible.map(item => item.index)).toEqual(expected[0]);
    for (const item of result.visible) expect(item).toBe(rows[item.index]);
    compare(result.nearest, expected[1]);
    expect(result.canFilter).toBe(expected[2]);
  });

  it.each(Object.entries(sides))('separates intrinsic value and OI turnover in %s', (key, args) => {
    const result = chainSideMeasures(...args);
    const expected = oracle.sides[key];
    if (!expected) throw new Error(key);
    compare(result.intrinsic, expected[0]);
    compare(result.rotation, expected[1]);
  });
});

it('uses the current ATM spot for distances and the time value rate', () => {
  const readings = [percentOfSpot(110 - 110, 110), percentOfSpot(2, 110), percentOfSpot(95 - 100, 100),
    percentOfSpot(NaN, 100), percentOfSpot(1, 0), percentOfSpot(1, NaN)];
  expect(readings.length).toBe(oracle.ratios.length);
  oracle.ratios.forEach((expected, i) => {
    const value = readings[i];
    if (value === undefined) throw new Error('Missing spot result ' + String(i));
    compare(value, expected);
  });
});
