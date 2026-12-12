import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { smileScale, smileSeries, type SmileXAxisMode } from '../web/src/components/options/volatilitySmileModel.js';

const fixture = readFileSync('fixtures/volatility_smile.json');
const reference = JSON.parse(fixture.toString('utf8')) as {
  smiles: Record<SmileXAxisMode, (number | null)[][]>;
  scales: Record<string, { positions: number[]; ticks: number[]; digits: number }>;
};
const rows = Object.freeze([
  { strike: 104, ivPct: 19.3, delta: null, moneynessPct: 4 },
  { strike: 107, ivPct: 20, delta: .17, moneynessPct: 7 },
  { strike: 0, ivPct: 30, delta: .8, moneynessPct: -100 },
  { strike: 100, ivPct: NaN, delta: 0, moneynessPct: 0 },
  { strike: 88, ivPct: 29.1, delta: Infinity, moneynessPct: -12 },
  { strike: 93, ivPct: 22, delta: -.21, moneynessPct: -7 },
].map(row => Object.freeze(row)));

const scales: Record<string, [Parameters<typeof smileScale>, number[]]> = {
  moneyness: [[[-12, null, 8], 56, 756, 4, 10], [0, -12, 7]],
  iv: [[[30, null, 18, NaN, 21], 192, 12, 4, 2], [19.3, 22, 29.1]],
  flat: [[[29], 40, 240, 2, 4], [29]],
  delta: [[[.17, -.21, 0], 50, 550, 4, .1], [-.21, 0, .17]],
  strike: [[[5000, 5000.05], 50, 625, 2, 10], [5000.01, 5000.04]],
};

function compare(actual: number[], expected: number[]) {
  expect(actual.length).toBe(expected.length);
  actual.forEach((x, i) => {
    const value = expected[i];
    if (value === undefined) throw new Error('Missing value ' + String(i));
    expect(Math.abs(value - x)).toBeLessThanOrEqual(1e-9);
  });
}

describe('Volatilidad · ejes y puntos de sonrisa', () => {
  it('reproduces the independent numeric ledger byte for byte', () => {
    expect(execFileSync('python', ['tools/gen_volatility_smile.py', '--stdout'])).toEqual(fixture);
  });
  it.each(['MONEYNESS', 'STRIKE', 'DELTA'] as const)('sorts by %s without substituting missing values', axis => {
    const curve = smileSeries(rows, axis);
    expect(curve.map(({ x, y, point }) => [point.strike, x, y])).toEqual(reference.smiles[axis]);
    for (const { point } of curve) expect(rows).toContain(point);
  });
  it('does not draw a previous smile on a delta axis or force a quote into an unknown base', () => {
    const prior = [{ strike: 103, moneynessPct: 3, ivPct: 15 }];
    expect(smileSeries(prior, 'DELTA')).toEqual([]);
    expect(smileSeries([{ strike: NaN, moneynessPct: 3, ivPct: 15 }], 'STRIKE')).toEqual([]);
    expect(smileSeries([{ strike: 100, moneynessPct: 0, ivPct: 0 }], 'MONEYNESS')[0]?.y).toBe(0);
  });
  it.each(Object.entries(scales))('matches Decimal coordinates for %s', (key, [input, values]) => {
    const expected = reference.scales[key];
    const result = smileScale(...input);
    if (!result || !expected) throw new Error(key);
    compare(result.ticks, expected.ticks);
    compare(values.map(result.map), expected.positions);
    expect(result.digits).toBe(expected.digits);
    expect(result.map(NaN)).toBeNaN();
  });
  it('declines empty axes and invalid layout inputs', () => {
    expect(smileScale([], 0, 100, 2, 1)).toBeNull();
    expect(smileScale([null, NaN], 0, 100, 2, 1)).toBeNull();
    expect(smileScale([2], 0, 100, 0, 1)).toBeNull();
    expect(smileScale([2], 50, 50, 1, 1)).toBeNull();
    expect(smileScale([2], 0, 100, 1, 0)).toBeNull();
  });
});
