/**
 * Pure monotonic clock-skew compensation for Windows wall-clock jumps and provider drift.
 *
 * Estimates `deltaMs = t_provider_utc_ms - t_local_wall_ms` via a sliding window of up to 15
 * valid samples (high-precision REST anchors or liquid WS lower-5th-percentile anchors),
 * advances corrected UTC time with monotonic `hrtimeNs`, and applies bounded ±10 ms/s slewing
 * so corrected timestamps never step backwards.
 */

export const DEFAULT_CLOCK_OFFSET_WINDOW_SIZE = 15;
export const MAX_REST_RTT_MS = 2_500;
export const DEFAULT_PROPAGATION_FLOOR_MS = 120;
export const DEFAULT_MAX_SLEW_MS_PER_SEC = 10;
export const DEFAULT_MAX_FUTURE_JITTER_MS = 250;

export interface WsQuoteOffsetSample {
  readonly providerEventUtcMs: number;
  readonly localRecvWallMs: number;
}

export interface MonotonicSkewedClockState {
  readonly nowUtcMs: number;
  readonly lastHrtimeNs: bigint;
  readonly lastRawWallMs: number;
  readonly targetOffsetMs: number;
  readonly appliedOffsetMs: number;
  readonly offsetSamplesMs: readonly number[];
  readonly anchorUtcMs?: number;
  readonly elapsedUtcMs?: number;
}

export interface ClockAdvanceOptions {
  readonly maxSamples?: number;
  readonly maxSlewMsPerSec?: number;
}

export type QuoteAgeStatus =
  | 'VALID'
  | 'CLAMPED_JITTER'
  | 'FUTURE_TIMESTAMP_ANOMALY'
  | 'INVALID_TIMESTAMP';

export interface QuoteAgeEvaluation {
  readonly ageMs: number;
  readonly status: QuoteAgeStatus;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function computeMedian(values: readonly number[]): number {
  const finite = values.filter((v) => Number.isFinite(v));
  const n = finite.length;
  if (n === 0) {
    return Number.NaN;
  }
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sorted[mid] ?? Number.NaN;
  }
  const lo = sorted[mid - 1];
  const hi = sorted[mid];
  if (lo === undefined || hi === undefined) {
    return Number.NaN;
  }
  return 0.5 * (lo + hi);
}

/**
 * Estimates clock offset `deltaMs = t_provider_utc_ms - t_local_wall_ms` from a REST observation
 * whose timestamp is derived from provider nanosecond/millisecond fields (never HTTP `Date` headers).
 * Rejects invalid timestamps or `rttMs` outside `[0, 2_500]` ms by returning `NaN`.
 */
export function sampleRestOffsetMs(
  providerEventUtcMs: number,
  localReqStartWallMs: number,
  localRespEndWallMs: number,
): number {
  if (
    !isFinitePositive(providerEventUtcMs) ||
    !isFinitePositive(localReqStartWallMs) ||
    !isFinitePositive(localRespEndWallMs)
  ) {
    return Number.NaN;
  }
  const rttMs = localRespEndWallMs - localReqStartWallMs;
  if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > MAX_REST_RTT_MS) {
    return Number.NaN;
  }
  return providerEventUtcMs - (localRespEndWallMs - rttMs / 2);
}

/**
 * Computes raw WS timestamp difference `q.t - localRecvWallMs` in milliseconds, or `NaN` if invalid.
 */
export function sampleWsQuoteDiffMs(
  providerEventUtcMs: number,
  localRecvWallMs: number,
): number {
  if (!isFinitePositive(providerEventUtcMs) || !isFinitePositive(localRecvWallMs)) {
    return Number.NaN;
  }
  return providerEventUtcMs - localRecvWallMs;
}

/**
 * Estimates clock offset from a recent window of liquid WS quote differences (`q.t - localRecvWallMs`)
 * using the upper 95th percentile (`pos = 0.95 * (n - 1)`, Type-7 linear interpolation) plus a
 * configurable physical propagation floor (`defaultPropagationFloorMs = 120` ms).
 *
 * Algebraic identity: because `d_i = q.t_i - localRecv_i = delta - L_i` with propagation latency
 * `L_i >= L_floor > 0`, the fastest 5% of arrivals (`L_p05`) correspond to the upper 95th percentile
 * of `d_i`, so `p95(q.t - localRecv) + floor === floor - p05(localRecv - q.t)`.
 */
export function estimateWsAnchorOffsetMs(
  diffsOrSamples: readonly (number | WsQuoteOffsetSample)[],
  defaultPropagationFloorMs = DEFAULT_PROPAGATION_FLOOR_MS,
): number {
  if (!Number.isFinite(defaultPropagationFloorMs) || defaultPropagationFloorMs < 0) {
    return Number.NaN;
  }
  const diffs: number[] = [];
  for (const entry of diffsOrSamples) {
    if (typeof entry === 'number') {
      if (Number.isFinite(entry)) {
        diffs.push(entry);
      }
    } else {
      const diff = sampleWsQuoteDiffMs(entry.providerEventUtcMs, entry.localRecvWallMs);
      if (Number.isFinite(diff)) {
        diffs.push(diff);
      }
    }
  }
  const n = diffs.length;
  if (n === 0) {
    return Number.NaN;
  }
  diffs.sort((a, b) => a - b);
  const pos = 0.95 * (n - 1);
  const loIdx = Math.floor(pos);
  const hiIdx = Math.ceil(pos);
  const loVal = diffs[loIdx];
  const hiVal = diffs[hiIdx];
  if (loVal === undefined || hiVal === undefined) {
    return Number.NaN;
  }
  const p95 = loVal + (pos - loIdx) * (hiVal - loVal);
  return p95 + defaultPropagationFloorMs;
}

/**
 * Advances the compensated UTC clock monotonically using `hrtimeNs`, applying the median offset
 * over a sliding window of up to `15` valid samples with bounded `±10 ms/s` slewing.
 */
export function advanceMonotonicSkewedClock(
  prevState: MonotonicSkewedClockState | null | undefined,
  hrtimeNs: bigint,
  rawWallMs: number,
  candidateSamples: readonly number[] = [],
  options: ClockAdvanceOptions = {},
): MonotonicSkewedClockState {
  const maxSamples =
    options.maxSamples !== undefined && Number.isInteger(options.maxSamples) && options.maxSamples >= 1
      ? options.maxSamples
      : DEFAULT_CLOCK_OFFSET_WINDOW_SIZE;
  const maxSlewMsPerSec =
    options.maxSlewMsPerSec !== undefined &&
    Number.isFinite(options.maxSlewMsPerSec) &&
    options.maxSlewMsPerSec >= 0
      ? options.maxSlewMsPerSec
      : DEFAULT_MAX_SLEW_MS_PER_SEC;

  const combinedSamples: number[] = prevState ? prevState.offsetSamplesMs.filter((s) => Number.isFinite(s)) : [];
  for (const sample of candidateSamples) {
    if (Number.isFinite(sample)) {
      combinedSamples.push(sample);
    }
  }
  const offsetSamplesMs =
    combinedSamples.length > maxSamples
      ? combinedSamples.slice(combinedSamples.length - maxSamples)
      : combinedSamples;
  const targetOffsetMs = computeMedian(offsetSamplesMs);
  const wallValid = isFinitePositive(rawWallMs);

  if (prevState === null || prevState === undefined || !isFinitePositive(prevState.nowUtcMs)) {
    const nextHrtimeNs =
      prevState !== null && prevState !== undefined && prevState.lastHrtimeNs > hrtimeNs
        ? prevState.lastHrtimeNs
        : hrtimeNs;
    if (!wallValid) {
      return {
        nowUtcMs: Number.NaN,
        lastHrtimeNs: nextHrtimeNs,
        lastRawWallMs: Number.NaN,
        targetOffsetMs,
        appliedOffsetMs: Number.NaN,
        offsetSamplesMs,
      };
    }
    const initialOffset = Number.isFinite(targetOffsetMs) ? targetOffsetMs : 0;
    return {
      nowUtcMs: rawWallMs + initialOffset,
      lastHrtimeNs: nextHrtimeNs,
      lastRawWallMs: rawWallMs,
      targetOffsetMs,
      appliedOffsetMs: initialOffset,
      offsetSamplesMs,
      anchorUtcMs: rawWallMs,
      elapsedUtcMs: initialOffset,
    };
  }

  const deltaNs = hrtimeNs > prevState.lastHrtimeNs ? hrtimeNs - prevState.lastHrtimeNs : 0n;
  const nextHrtimeNs = hrtimeNs > prevState.lastHrtimeNs ? hrtimeNs : prevState.lastHrtimeNs;
  const dtMs = Number(deltaNs) / 1_000_000;
  const anchorUtcMs = prevState.anchorUtcMs ?? prevState.nowUtcMs;
  const prevElapsedMs = prevState.elapsedUtcMs ?? prevState.nowUtcMs - anchorUtcMs;
  const baseElapsedMs = prevElapsedMs + dtMs;
  const hasValidWall = isFinitePositive(rawWallMs);

  if (!Number.isFinite(targetOffsetMs) || !hasValidWall) {
    const nextElapsedMs = Math.max(prevElapsedMs, baseElapsedMs);
    const nextNowUtcMs = Math.max(prevState.nowUtcMs, anchorUtcMs + nextElapsedMs);
    return {
      nowUtcMs: nextNowUtcMs,
      lastHrtimeNs: nextHrtimeNs,
      lastRawWallMs: hasValidWall ? rawWallMs : prevState.lastRawWallMs,
      targetOffsetMs,
      appliedOffsetMs: hasValidWall ? nextElapsedMs - (rawWallMs - anchorUtcMs) : Number.NaN,
      offsetSamplesMs,
      anchorUtcMs,
      elapsedUtcMs: nextElapsedMs,
    };
  }

  const wallDeltaFromAnchorMs = rawWallMs - anchorUtcMs;
  const desiredElapsedMs = wallDeltaFromAnchorMs + targetOffsetMs;
  const maxSlewMs = maxSlewMsPerSec * (dtMs / 1_000);
  const errMs = desiredElapsedMs - baseElapsedMs;
  const slewMs = Math.max(-maxSlewMs, Math.min(maxSlewMs, errMs));
  const nextElapsedMs = Math.max(prevElapsedMs, baseElapsedMs + slewMs);
  const nextNowUtcMs = Math.max(prevState.nowUtcMs, anchorUtcMs + nextElapsedMs);

  return {
    nowUtcMs: nextNowUtcMs,
    lastHrtimeNs: nextHrtimeNs,
    lastRawWallMs: rawWallMs,
    targetOffsetMs,
    appliedOffsetMs: nextElapsedMs - wallDeltaFromAnchorMs,
    offsetSamplesMs,
    anchorUtcMs,
    elapsedUtcMs: nextElapsedMs,
  };
}

/**
 * Evaluates compensated quote age in milliseconds with explicit future-timestamp anomaly reporting.
 * Residual jitter `<= 250 ms` ahead of `nowUtcMs` clamps to `0`; excess `> 250 ms` returns `NaN`
 * and `FUTURE_TIMESTAMP_ANOMALY`.
 */
export function evaluateCompensatedQuoteAge(
  nowUtcMs: number,
  eventUtcMs: number,
  maxFutureJitterMs = DEFAULT_MAX_FUTURE_JITTER_MS,
): QuoteAgeEvaluation {
  if (
    !isFinitePositive(nowUtcMs) ||
    !isFinitePositive(eventUtcMs) ||
    !Number.isFinite(maxFutureJitterMs) ||
    maxFutureJitterMs < 0
  ) {
    return { ageMs: Number.NaN, status: 'INVALID_TIMESTAMP' };
  }
  const ageMs = nowUtcMs - eventUtcMs;
  if (ageMs >= 0) {
    return { ageMs, status: 'VALID' };
  }
  const futureLeadMs = -ageMs;
  if (futureLeadMs <= maxFutureJitterMs) {
    return { ageMs: 0, status: 'CLAMPED_JITTER' };
  }
  return { ageMs: Number.NaN, status: 'FUTURE_TIMESTAMP_ANOMALY' };
}

/**
 * Pure numeric helper returning compensated quote age in milliseconds (`>= 0`) or `NaN`.
 */
export function computeCompensatedQuoteAgeMs(
  nowUtcMs: number,
  eventUtcMs: number,
  maxFutureJitterMs = DEFAULT_MAX_FUTURE_JITTER_MS,
): number {
  return evaluateCompensatedQuoteAge(nowUtcMs, eventUtcMs, maxFutureJitterMs).ageMs;
}
