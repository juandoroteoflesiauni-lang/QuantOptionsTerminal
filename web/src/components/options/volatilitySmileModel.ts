export type SmileXAxisMode = 'MONEYNESS' | 'STRIKE' | 'DELTA';

type Observation = {
  readonly strike: number;
  readonly moneynessPct: number;
  readonly delta?: number | null;
  readonly ivPct: number | null;
};

/** Deltas are signed. Prior composite points have no delta coordinate.
 * Preserve an absent IV as a break in the curve, never as a zero.
 */
export function smileSeries<T extends Observation>(rows: readonly T[], axis: SmileXAxisMode) {
  return rows.flatMap(point => {
    const x = axis === 'MONEYNESS' ? point.moneynessPct : axis === 'STRIKE' ? point.strike : point.delta;
    if (x == null || !Number.isFinite(x) || !Number.isFinite(point.strike) || point.strike <= 0) return [];
    const y = point.ivPct !== null && Number.isFinite(point.ivPct) ? point.ivPct : null;
    return [{ point, x, y }];
  }).sort((a, b) => a.x - b.x);
}

/** Linear axis in plot pixels. A flat series gets space around its only value.
 * A large nominal price is kept inside the axis even for a tiny price range.
 */
export function smileScale(
  values: readonly (number | null)[], start: number, end: number, intervals: number, flatSpan: number,
) {
  if (![start, end, flatSpan].every(Number.isFinite) || !Number.isInteger(intervals) ||
      intervals < 1 || flatSpan <= 0 || start === end) return null;
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) continue;
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  if (low === high) {
    low -= flatSpan / 2;
    high += flatSpan / 2;
  }
  const span = high - low;
  if (!Number.isFinite(span) || span <= 0) return null;
  const step = span / intervals;
  // Aim for at least six units of the last printed decimal per tick.
  const digits = Math.min(6, Math.max(0, Math.ceil(Math.log10(6 / step))));
  // Scale first, then subtract, to avoid cancellation with narrow strike steps.
  const factor = Math.max(Math.abs(low), Math.abs(high)) < 1e9 ? 10 ** digits : 1;
  const origin = low * factor;
  const width = high * factor - origin;
  const ticks = Array.from({ length: intervals + 1 }, (_, i) => low + i * step);
  return {
    low, high, digits, ticks,
    map: (value: number) => Number.isFinite(value) ? start + (value * factor - origin) / width * (end - start) : NaN,
  };
}
