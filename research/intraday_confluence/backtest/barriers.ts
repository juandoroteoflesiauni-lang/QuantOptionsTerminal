import type { Bar } from '../../../src/core/types.js';

export interface BarrierRequest {
  readonly decisionTime: number;
  readonly entry: number;
  readonly volatility: number;
  readonly horizonSeconds: number;
  readonly sessionClose: number;
  readonly upperMultiplier: number;
  readonly lowerMultiplier: number;
  readonly side: 1 | -1;
}

type LabelStatus = 'RESOLVED' | 'DOUBLE_TOUCH' | 'INCOMPLETE' | 'INVALID';

export interface BarrierResult {
  readonly status: LabelStatus;
  readonly outcome: -1 | 0 | 1 | null;
  readonly resolutionTime: number;
  readonly upper: number;
  readonly lower: number;
  readonly mfe: number;
  readonly mae: number;
  readonly timeToMfe: number;
  readonly timeToMae: number;
  readonly timeToTarget: number;
}

/** Evaluates one path of finalized, chronological minute bars beginning at decisionTime. */
export function labelMinuteBarriers(input: BarrierRequest, path: readonly Bar[]): BarrierResult {
  const { decisionTime, entry, volatility, horizonSeconds, sessionClose, upperMultiplier, lowerMultiplier, side } = input;
  const expiry = decisionTime + horizonSeconds;
  const upper = entry * (1 + upperMultiplier * volatility);
  const lower = entry * (1 - lowerMultiplier * volatility);
  const unavailable = {
    outcome: null, resolutionTime: Number.NaN, upper, lower,
    mfe: Number.NaN, mae: Number.NaN, timeToMfe: Number.NaN, timeToMae: Number.NaN, timeToTarget: Number.NaN,
  };
  if (
    !Number.isSafeInteger(decisionTime) || decisionTime % 60 !== 0 ||
    !Number.isSafeInteger(sessionClose) || sessionClose % 60 !== 0 ||
    !Number.isSafeInteger(horizonSeconds) || horizonSeconds < 60 || horizonSeconds % 60 !== 0 ||
    ![entry, volatility, upperMultiplier, lowerMultiplier].every((value) => Number.isFinite(value) && value > 0) ||
    !Number.isFinite(upper) || !(0 < lower && lower < entry && entry < upper)
  ) return { ...unavailable, status: 'INVALID' };

  if (expiry > sessionClose) return { ...unavailable, status: 'INCOMPLETE' };
  let status: LabelStatus = 'RESOLVED';
  let outcome: -1 | 0 | 1 | null = 0;
  let resolutionTime = expiry;
  let mfe = 0;
  let mae = 0;
  let timeToMfe = 0;
  let timeToMae = 0;

  for (let index = 0, time = decisionTime; time < expiry; index += 1, time += 60) {
    const bar = path[index];
    if (bar?.time !== time || !Number.isFinite(bar.high) ||
        !Number.isFinite(bar.low) || bar.low <= 0 || bar.high < bar.low) {
      return { ...unavailable, status: 'INCOMPLETE' };
    }

    const elapsed = time + 60 - decisionTime;
    const favorable = side * ((side === 1 ? bar.high : bar.low) - entry);
    const adverse = side * ((side === 1 ? bar.low : bar.high) - entry);
    if (favorable > mfe) {
      mfe = favorable;
      timeToMfe = elapsed;
    }
    if (adverse < mae) {
      mae = adverse;
      timeToMae = elapsed;
    }

    if (outcome !== 0) continue;
    const up = bar.high >= upper;
    const down = bar.low <= lower;
    if (!up && !down) continue;
    resolutionTime = time + 60;
    if (up && down) {
      outcome = null;
      status = 'DOUBLE_TOUCH';
    } else {
      outcome = up ? 1 : -1;
    }
  }

  return {
    status, outcome, resolutionTime, upper, lower, mfe, mae, timeToMfe, timeToMae,
    timeToTarget: outcome === side ? resolutionTime - decisionTime : Number.NaN,
  };
}
