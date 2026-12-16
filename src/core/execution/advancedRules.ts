import type { Micros } from './brokerContract.js';

export type SpotTriggerDirection = 'ABOVE' | 'BELOW';

export interface TrailingTpConfigValidationInput {
  readonly trailingOffsetMicros: Micros | null | undefined;
  readonly trailingPctBps: number | null | undefined;
  readonly activationProfitMicros?: Micros | null;
}

export type TrailingTpConfigValidationResult =
  | {
      readonly ok: true;
      readonly mode: 'OFFSET' | 'PCT_BPS';
      readonly trailingOffsetMicros: Micros | null;
      readonly trailingPctBps: number | null;
      readonly activationProfitMicros: Micros;
    }
  | {
      readonly ok: false;
      readonly code: 'INVALID_TRAILING_CONFIG';
      readonly reason: string;
    };

export interface EvaluateTrailingTpInput {
  readonly openNetDebitMicros: Micros;
  readonly closeNetDebitMicros: Micros;
  readonly prevHighWaterMarkMicros: Micros | null;
  readonly prevArmed: boolean;
  readonly activationProfitMicros?: Micros | null;
  readonly trailingOffsetMicros: Micros | null | undefined;
  readonly trailingPctBps: number | null | undefined;
}

export interface EvaluateTrailingTpResult {
  readonly ok: boolean;
  readonly errorCode: 'INVALID_TRAILING_CONFIG' | null;
  readonly pnlUnitMicros: Micros;
  readonly armed: boolean;
  readonly hwmMicros: Micros | null;
  readonly trailMicros: Micros;
  readonly stopLevelMicros: Micros | null;
  readonly triggered: boolean;
}

export interface EvaluateSpotTriggerInput {
  readonly direction: SpotTriggerDirection;
  readonly levelMicros: Micros;
  readonly hysteresisBps: number;
  readonly debounceMs: number;
  readonly spotMicros: Micros | null | undefined;
  readonly nowUtcMs: number;
  readonly prevConditionSinceMs: number | null;
}

export interface EvaluateSpotTriggerResult {
  readonly ok: boolean;
  readonly errorCode: 'INVALID_SPOT_TRIGGER_CONFIG' | 'UNAVAILABLE_SPOT' | null;
  readonly entryThresholdMicros: Micros;
  readonly conditionMet: boolean;
  readonly conditionSinceMs: number | null;
  readonly elapsedMs: number;
  readonly triggered: boolean;
}

/**
 * Validates strict XOR between `trailingOffsetMicros > 0n` and `0 < trailingPctBps < 10_000`.
 */
export function validateTrailingTpConfig(
  input: TrailingTpConfigValidationInput,
): TrailingTpConfigValidationResult {
  const offset = input.trailingOffsetMicros ?? null;
  const pctBps = input.trailingPctBps ?? null;
  const activation = input.activationProfitMicros ?? 1n;

  if (activation < 0n) {
    return {
      ok: false,
      code: 'INVALID_TRAILING_CONFIG',
      reason: 'activationProfitMicros must be >= 0n',
    };
  }

  const hasOffset = offset !== null;
  const hasPct = pctBps !== null;

  if (hasOffset === hasPct) {
    return {
      ok: false,
      code: 'INVALID_TRAILING_CONFIG',
      reason: hasOffset
        ? 'Specify either trailingOffsetMicros or trailingPctBps, never both'
        : 'Specify either trailingOffsetMicros > 0 or 0 < trailingPctBps < 10000',
    };
  }

  if (hasOffset) {
    if (offset <= 0n) {
      return {
        ok: false,
        code: 'INVALID_TRAILING_CONFIG',
        reason: 'trailingOffsetMicros must be strictly positive',
      };
    }
    return {
      ok: true,
      mode: 'OFFSET',
      trailingOffsetMicros: offset,
      trailingPctBps: null,
      activationProfitMicros: activation,
    };
  }

  if (typeof pctBps !== 'number' || !Number.isSafeInteger(pctBps) || pctBps <= 0 || pctBps >= 10_000) {
    return {
      ok: false,
      code: 'INVALID_TRAILING_CONFIG',
      reason: 'trailingPctBps must be an integer in (0, 10000)',
    };
  }

  return {
    ok: true,
    mode: 'PCT_BPS',
    trailingOffsetMicros: null,
    trailingPctBps: pctBps,
    activationProfitMicros: activation,
  };
}

/**
 * Pure Trailing Take-Profit HWM state machine operating in exact `Micros` (`1 USD = 1_000_000n`).
 * - `pnlUnitMicros = -(openNetDebitMicros + closeNetDebitMicros)`
 * - Arms HWM when `pnlUnitMicros >= activationProfitMicros` (`default = 1n`)
 * - Computes `trailMicros = offset` OR `(hwm * BigInt(trailingPctBps)) / 10_000n`
 * - Triggers when `armed && trailMicros > 0n && pnlUnitMicros <= hwm - trailMicros`.
 */
export function evaluateTrailingTpStep(
  input: EvaluateTrailingTpInput,
): EvaluateTrailingTpResult {
  const cfg = validateTrailingTpConfig({
    trailingOffsetMicros: input.trailingOffsetMicros,
    trailingPctBps: input.trailingPctBps,
    activationProfitMicros: input.activationProfitMicros ?? 1n,
  });

  const pnlUnitMicros = -(input.openNetDebitMicros + input.closeNetDebitMicros);
  if (!cfg.ok) {
    return {
      ok: false,
      errorCode: cfg.code,
      pnlUnitMicros,
      armed: input.prevArmed,
      hwmMicros: input.prevHighWaterMarkMicros,
      trailMicros: 0n,
      stopLevelMicros: null,
      triggered: false,
    };
  }

  const armed = input.prevArmed || pnlUnitMicros >= cfg.activationProfitMicros;
  let hwmMicros: Micros | null = input.prevHighWaterMarkMicros;
  if (armed) {
    if (hwmMicros === null || pnlUnitMicros > hwmMicros) {
      hwmMicros = pnlUnitMicros;
    }
  }

  let trailMicros = 0n;
  if (armed && hwmMicros !== null) {
    if (cfg.mode === 'OFFSET' && cfg.trailingOffsetMicros !== null) {
      trailMicros = cfg.trailingOffsetMicros;
    } else if (cfg.mode === 'PCT_BPS' && cfg.trailingPctBps !== null && hwmMicros > 0n) {
      trailMicros = (hwmMicros * BigInt(cfg.trailingPctBps)) / 10_000n;
    }
  }

  const stopLevelMicros =
    armed && hwmMicros !== null && trailMicros > 0n ? hwmMicros - trailMicros : null;
  const triggered =
    armed && stopLevelMicros !== null && trailMicros > 0n && pnlUnitMicros <= stopLevelMicros;

  return {
    ok: true,
    errorCode: null,
    pnlUnitMicros,
    armed,
    hwmMicros,
    trailMicros,
    stopLevelMicros,
    triggered,
  };
}

/**
 * Pure Spot Trigger evaluation using Schmitt-trigger hysteresis + time debounce (`ms`)
 * so single-tick wicks around a structural level never cause false triggers.
 */
export function evaluateSpotTriggerStep(
  input: EvaluateSpotTriggerInput,
): EvaluateSpotTriggerResult {
  if (
    input.levelMicros <= 0n ||
    !Number.isSafeInteger(input.hysteresisBps) ||
    input.hysteresisBps < 0 ||
    input.hysteresisBps >= 10_000 ||
    !Number.isSafeInteger(input.debounceMs) ||
    input.debounceMs < 0 ||
    !Number.isFinite(input.nowUtcMs)
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_SPOT_TRIGGER_CONFIG',
      entryThresholdMicros: input.levelMicros,
      conditionMet: false,
      conditionSinceMs: null,
      elapsedMs: 0,
      triggered: false,
    };
  }

  const bandDelta = (input.levelMicros * BigInt(input.hysteresisBps)) / 10_000n;
  const entryThresholdMicros =
    input.direction === 'ABOVE'
      ? input.levelMicros + bandDelta
      : input.levelMicros - bandDelta;

  if (input.spotMicros === null || input.spotMicros === undefined || input.spotMicros <= 0n) {
    return {
      ok: false,
      errorCode: 'UNAVAILABLE_SPOT',
      entryThresholdMicros,
      conditionMet: false,
      conditionSinceMs: null,
      elapsedMs: 0,
      triggered: false,
    };
  }

  const crossedEntry =
    input.direction === 'ABOVE'
      ? input.hysteresisBps === 0
        ? input.spotMicros > entryThresholdMicros
        : input.spotMicros >= entryThresholdMicros
      : input.hysteresisBps === 0
        ? input.spotMicros < entryThresholdMicros
        : input.spotMicros <= entryThresholdMicros;

  const remainsBeyondLevel =
    input.direction === 'ABOVE'
      ? input.spotMicros > input.levelMicros
      : input.spotMicros < input.levelMicros;

  if (input.prevConditionSinceMs === null) {
    if (!crossedEntry) {
      return {
        ok: true,
        errorCode: null,
        entryThresholdMicros,
        conditionMet: false,
        conditionSinceMs: null,
        elapsedMs: 0,
        triggered: false,
      };
    }
    const conditionSinceMs = input.nowUtcMs;
    const triggered = input.debounceMs === 0;
    return {
      ok: true,
      errorCode: null,
      entryThresholdMicros,
      conditionMet: true,
      conditionSinceMs,
      elapsedMs: 0,
      triggered,
    };
  }

  if (!remainsBeyondLevel) {
    return {
      ok: true,
      errorCode: null,
      entryThresholdMicros,
      conditionMet: false,
      conditionSinceMs: null,
      elapsedMs: 0,
      triggered: false,
    };
  }

  const conditionSinceMs =
    input.nowUtcMs >= input.prevConditionSinceMs ? input.prevConditionSinceMs : input.nowUtcMs;
  const elapsedMs = Math.max(0, input.nowUtcMs - conditionSinceMs);
  const triggered = elapsedMs >= input.debounceMs;

  return {
    ok: true,
    errorCode: null,
    entryThresholdMicros,
    conditionMet: true,
    conditionSinceMs,
    elapsedMs,
    triggered,
  };
}
