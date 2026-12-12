import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { predictFrozenMultinomial } from '../research/intraday_confluence/backtest/frozen_inference.js';
import type { FrozenMultinomial } from '../research/intraday_confluence/backtest/frozen_inference.js';

const vector = JSON.parse(readFileSync(new URL('../fixtures/iqce_frozen_inference_reference.json', import.meta.url), 'utf8')) as {
  readonly model: FrozenMultinomial;
  readonly cases: readonly { readonly features: readonly number[]; readonly expected: readonly number[] }[];
};

describe('IQCE Python to TypeScript probability inference', () => {
  it('matches the independent test vectors with clipping, interpolation and normalized mass', () => {
    Object.freeze(vector.model);
    for (const { features, expected } of vector.cases) {
      const actual = predictFrozenMultinomial(vector.model, Object.freeze(features));
      expect(actual).toHaveLength(3);
      expect(actual.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
      expected.forEach((p, index) => {
        expect(Math.abs(Number(actual[index]) - p)).toBeLessThanOrEqual(1e-9);
      });
    }
  });

  it('represents invalid features or calibration as uncomputable', () => {
    expect(predictFrozenMultinomial(vector.model, [Number.NaN, 0, 0]).every(Number.isNaN)).toBe(true);
    const invalid = { ...vector.model, isotonic: [] };
    expect(predictFrozenMultinomial(invalid, [0, 0, 0]).every(Number.isNaN)).toBe(true);
  });
});
