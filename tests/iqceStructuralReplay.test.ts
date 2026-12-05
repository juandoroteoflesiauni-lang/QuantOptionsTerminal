import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/core/types.js';
import { replayStructuralSession } from '../research/intraday_confluence/backtest/structural.js';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/iqce_structural_replay_reference.json', import.meta.url), 'utf8')) as readonly {
  readonly bars: readonly Bar[];
  readonly expected: {
    readonly tradeDate: string; readonly decisionTime: number; readonly entry: number;
    readonly side: number; readonly level: number; readonly vwapDistance: number;
    readonly atrRatio: number; readonly volatility: number; readonly sessionClose: number;
  };
}[];

describe('IQCE structural replay', () => {
  for (const { bars, expected } of fixture) {
    it(`matches the independent arithmetic and NYSE clock on ${expected.tradeDate}`, () => {
      bars.forEach(Object.freeze);
      Object.freeze(bars);
      const input = {
        symbol: 'SPY', bars, otherBars: bars, previousBars: [],
        clusterWidthSigma: 0.2, approachWidthSigma: 0.1,
      } as const;
      const prefix = replayStructuralSession(input);
      expect(prefix).toHaveLength(1);
      const event = prefix[0];
      if (event === undefined) throw new Error('Missing approach');
      const last = bars.at(-1);
      if (last === undefined) throw new Error('Missing last bar');
      expect(event.decisionTime).toBe(expected.decisionTime);
      expect(event.tradeDate).toBe(expected.tradeDate);
      expect(event.sessionClose).toBe(expected.sessionClose);
      expect(event.entry).toBe(expected.entry);
      expect(event.side).toBe(expected.side);
      expect(event.zone.low).toBeCloseTo(expected.level, 9);
      expect(event.volatility).toBeCloseTo(expected.volatility, 9);
      expect(event.features['vwap_distance']).toBeCloseTo(expected.vwapDistance, 9);
      expect(event.features['atr_ratio']).toBeCloseTo(expected.atrRatio, 9);
      const future = { time: last.time + 60, open: 110, high: 111, low: 109, close: 110, volume: 100, vw: 110 };
      expect(replayStructuralSession({ ...input, bars: [...bars, future] })
        .filter((sample) => sample.decisionTime <= event.decisionTime)).toEqual(prefix);
      expect(() => replayStructuralSession({ ...input, bars: [...bars, last] })).toThrow('deduplicated');
      expect(() => replayStructuralSession({ ...input, bars: [...bars].reverse() })).toThrow('chronological');
    });
  }
});
