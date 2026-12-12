import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { replayStructuralSession } from './structural.js';
import type { Bar } from '../../../src/core/types.js';

interface SessionInput {
  readonly trade_date: string;
  readonly SPY: readonly Bar[];
  readonly QQQ: readonly Bar[];
  readonly eligible: boolean;
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
let compared = 0;
let samples = 0;
let previous: SessionInput | undefined;
for await (const line of reader) {
  const current = JSON.parse(line) as SessionInput;
  if (current.trade_date > '2026-05-27' ||
      [...current.SPY, ...current.QQQ].some((bar) => bar.time + 60 > 1779912000)) {
    throw new Error('HoldoutBarrierBreachError');
  }
  if (current.eligible && previous !== undefined) {
    for (const symbol of ['SPY', 'QQQ'] as const) {
      const other = symbol === 'SPY' ? 'QQQ' : 'SPY';
      const input = {
        symbol, bars: current[symbol], otherBars: current[other], previousBars: previous[symbol],
        clusterWidthSigma: 0.20, approachWidthSigma: 0.25,
      } as const;
      const full = replayStructuralSession(input);
      const first = full[0];
      if (first === undefined) continue;
      for (const minutes of [0, 12, 36, 74, 111]) {
        const cutoff: number = first.decisionTime + minutes * 60;
        const prefix = replayStructuralSession({
          ...input,
          bars: input.bars.filter((bar) => bar.time + 60 <= cutoff),
          otherBars: input.otherBars.filter((bar) => bar.time + 60 <= cutoff),
        });
        assert.deepEqual(prefix, full.filter((event) => event.decisionTime <= cutoff));
        compared += 1;
        samples += prefix.length;
      }
    }
  }
  previous = current;
}
if (compared < 5) throw new Error('At least five real-data cuts required');
console.log(`Exact causal prefix equality: ${compared} real-data cuts, ${samples} decision snapshots.`);
