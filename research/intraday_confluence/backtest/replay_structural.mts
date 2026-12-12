import { createInterface } from 'node:readline';
import type { Bar } from '../../../src/core/types.js';
import { replayStructuralSession } from './structural.js';
import type { StructuralInput } from './structural.js';
import { labelMinuteBarriers } from './barriers.js';

interface SessionLine {
  readonly trade_date: string;
  readonly SPY: readonly Bar[];
  readonly QQQ: readonly Bar[];
  readonly eligible: boolean;
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
const symbols = ['SPY', 'QQQ'] as const;
const cut = 1779912000;
let previous: SessionLine | undefined;

for await (const line of reader) {
  const session = JSON.parse(line) as SessionLine;
  if (session.trade_date > '2026-05-27' ||
      symbols.some((symbol) => session[symbol].some((bar) => bar.time + 60 > cut))) {
    throw new Error('HoldoutBarrierBreachError');
  }
  if (previous !== undefined && previous.trade_date >= session.trade_date) {
    throw new Error('Replay sessions must be chronological and distinct');
  }
  if (session.eligible) {
    for (const symbol of symbols) {
      const other = symbol === 'SPY' ? 'QQQ' : 'SPY';
      const bars = session[symbol];
      const barIndices = new Map(bars.map((bar, i) => [bar.time, i] as const));
      const input: StructuralInput = {
        symbol, bars, otherBars: session[other], previousBars: previous?.[symbol] ?? [],
        clusterWidthSigma: 0.20, approachWidthSigma: 0.25,
      };
      const approaches = replayStructuralSession(input);
      for (const approach of approaches) {
        const from = barIndices.get(approach.decisionTime);
        const results = [3, 5, 15].map((minutes) => ({
          minutes,
          ...labelMinuteBarriers({
            ...approach,
            horizonSeconds: minutes * 60,
            upperMultiplier: 1,
            lowerMultiplier: 1,
          }, from === undefined ? [] : bars.slice(from, from + minutes)),
        }));
        if (!process.stdout.write(JSON.stringify({ ...approach, results }) + '\n')) {
          await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
        }
      }
    }
  }
  previous = session;
}
