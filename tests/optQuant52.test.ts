import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SviParams } from '../src/core/ggal/dualDensity.js';
import { sviButterflyFree, sviCalendarFree } from '../src/core/options/sviSurface.js';

const ref = JSON.parse(readFileSync('fixtures/opt_quant52_reference.json','utf8')) as {
  calendar: { name: string; near: SviParams; far: SviParams; expected: boolean }[];
  butterfly: { s: SviParams; expected: boolean }[];
};

describe('OPT-QUANT-5.2 | global SVI certificates', () => {
  for (const { name, near, far, expected } of ref.calendar) {
    it(name, () => {
      const frozen = [Object.freeze(near), Object.freeze(far)] as const;
      expect(sviCalendarFree(...frozen)).toBe(expected);
      expect(sviCalendarFree(...frozen)).toBe(expected);
    });
  }
  ref.butterfly.forEach(({ s, expected }, i) => {
    it('Durrleman witness or global bound '+String(i), () => {
      expect(sviButterflyFree(Object.freeze(s))).toBe(expected);
    });
  });

  const s = { a: .125, b: .125, sigma: .5, m: 0, rho: 0 };
  it('validates both domains before the identical-shape shortcut', () => {
    for (const change of [{ sigma: 0 }, { sigma: -1 }, { b: -.1 }, { rho: -1 }, { rho: 1 },
      { b: 2 }, { a: -.0625 }, { a: -.125 }, { a: 0, b: 0 },
      ...Object.keys(s).flatMap(key => [NaN, Infinity, -Infinity].map(v => ({ [key]: v })))]) {
      const invalid = { ...s, ...change };
      expect(sviCalendarFree(invalid, invalid)).toBe(false);
      expect(sviCalendarFree(invalid, s)).toBe(false);
      expect(sviCalendarFree(s, invalid)).toBe(false);
      expect(sviButterflyFree(invalid)).toBe(false);
    }
  });

  it('keeps a strictly positive minimum even with negative a and handles subnormal inputs', () => {
    const positive = { ...s, a: -.06249999999999999 };
    expect(sviCalendarFree(positive, positive)).toBe(true);
    const tiny = { ...s, sigma: Number.MIN_VALUE };
    expect(sviCalendarFree(tiny, { ...s, b: 0 })).toBe(false);
    expect(sviCalendarFree({ ...tiny, b: 0 }, tiny)).toBe(true);
    expect(sviButterflyFree(tiny)).toBe(true);
  });

  it('checks exact wing slopes around two even when the float product rounds to two', () => {
    const below = { ...s, b: 1.3333333333333333, rho: .5 };
    const above = { ...below, b: 1.3333333333333335 };
    expect(sviCalendarFree(below, below)).toBe(true);
    expect(sviCalendarFree(above, above)).toBe(false);
  });
});
