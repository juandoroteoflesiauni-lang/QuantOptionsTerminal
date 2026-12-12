import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/core/types.js';
import { labelMinuteBarriers } from '../research/intraday_confluence/backtest/barriers.js';
import type { BarrierRequest, BarrierResult } from '../research/intraday_confluence/backtest/barriers.js';

const cases = JSON.parse(readFileSync(new URL('../fixtures/iqce_minute_barriers_reference.json', import.meta.url), 'utf8')) as readonly {
  readonly name: string;
  readonly request: BarrierRequest;
  readonly bars: readonly Bar[];
  readonly expected: Readonly<Record<keyof BarrierResult, string | number | null>>;
}[];

describe('IQCE finalized-minute barrier labels', () => {
  for (const { name, request, bars, expected } of cases) {
    it(name, () => {
      Object.freeze(request);
      bars.forEach(Object.freeze);
      Object.freeze(bars);
      const actual = labelMinuteBarriers(request, bars);
      for (const key of Object.keys(expected) as (keyof BarrierResult)[]) {
        const expectedValue = expected[key];
        const actualValue = actual[key];
        if (typeof expectedValue === 'number') {
          expect(typeof actualValue).toBe('number');
          expect(Math.abs(Number(actualValue) - expectedValue)).toBeLessThanOrEqual(1e-9);
        } else if (expectedValue === null && key !== 'outcome') {
          expect(actualValue).toBeNaN();
        } else {
          expect(actualValue).toBe(expectedValue);
        }
      }
    });
  }

  it('does not change a matured label after receiving a bar outside the horizon', () => {
    const example = cases[0];
    if (example === undefined) throw new Error('Missing reference case');
    const edge = example.request.decisionTime + example.request.horizonSeconds;
    const future = { time: edge, open: 100, high: 300, low: 1, close: 200, volume: 300 };
    expect(labelMinuteBarriers(example.request, [...example.bars, future]))
      .toEqual(labelMinuteBarriers(example.request, example.bars));
  });
});
