import type { Micros } from './brokerContract.js';
import { roundToTickMicros } from './decimalMicros.js';
import { computeComboAlpha, type SyntheticNbboResult, type ValidatedNbboLeg } from './syntheticNbbo.js';

export const COB_LATENCY_DELTA_0 = 0.04;
export const COB_LOGISTIC_K = 10.0;
export const COB_ATTEMPT_DECAY_RATE = 0.45;
export const COB_ALPHA_RESET_IMPROVEMENT = 0.02;
export const DEFAULT_COMBO_OPRA_TICK_MICROS: Micros = 10_000n;

export const COB_LAMBDA_LEGS: Readonly<Record<1 | 2 | 3 | 4, number>> = Object.freeze({
  1: 0.0,
  2: 0.03,
  3: 0.09,
  4: 0.15,
});

export type Xoshiro128State = readonly [number, number, number, number];

export interface CobRetryTrackerState {
  readonly orderId: string;
  readonly revision: number;
  readonly attemptCount: number;
  readonly bestAlphaEffSeen: number;
}

export interface CalibratedCobMatchInput {
  readonly orderId: string;
  readonly revision: number;
  readonly remainingQty: number;
  readonly limitNetDebitMicros: Micros;
  readonly nbbo: SyntheticNbboResult;
  readonly minLegTradeCount60s?: number;
  readonly prevMidMicros?: Micros | null;
  readonly prevAttemptState?: CobRetryTrackerState | null;
  readonly rngState: Xoshiro128State;
  readonly comboTickMicros?: Micros;
}

export interface StrictNaturalMatchInput {
  readonly remainingQty: number;
  readonly limitNetDebitMicros: Micros;
  readonly nbbo: SyntheticNbboResult;
  readonly epsSlipMicros?: Micros;
  readonly comboTickMicros?: Micros;
}

export interface ProjectedLegFill {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly fillPriceMicros: Micros;
  readonly minTickMicros: Micros;
}

export type CobMatchFailureReason =
  | 'NBBO_REJECTED'
  | 'INVALID_ORDER_QTY'
  | 'INVALID_ACTIVITY_NU60'
  | 'INVALID_RNG_STATE'
  | 'STALE_REVISION'
  | 'UNREPRESENTABLE_TICK';

export interface CalibratedCobMatchResult {
  readonly ok: boolean;
  readonly reason: CobMatchFailureReason | null;
  readonly filled: boolean;
  readonly deterministic: boolean;
  readonly pFill: number;
  readonly alpha: number;
  readonly adverseDrift: number;
  readonly alphaEff: number;
  readonly x0: number;
  readonly attemptCount: number;
  readonly drawU: number | null;
  readonly nextRngState: Xoshiro128State;
  readonly nextAttemptState: CobRetryTrackerState | null;
  readonly fillQty: number;
  readonly fillNetDebitMicros: Micros | null;
  readonly legFills: readonly ProjectedLegFill[];
}

export interface StrictNaturalMatchResult {
  readonly ok: boolean;
  readonly reason: CobMatchFailureReason | null;
  readonly filled: boolean;
  readonly thresholdNetDebitMicros: Micros | null;
  readonly fillQty: number;
  readonly fillNetDebitMicros: Micros | null;
  readonly legFills: readonly ProjectedLegFill[];
}

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function isValidXoshiroState(state: Xoshiro128State): boolean {
  const [s0, s1, s2, s3] = state;
  if (
    !Number.isInteger(s0) ||
    !Number.isInteger(s1) ||
    !Number.isInteger(s2) ||
    !Number.isInteger(s3) ||
    s0 < 0 ||
    s0 > 0xffff_ffff ||
    s1 < 0 ||
    s1 > 0xffff_ffff ||
    s2 < 0 ||
    s2 > 0xffff_ffff ||
    s3 < 0 ||
    s3 > 0xffff_ffff
  ) {
    return false;
  }
  return (s0 | s1 | s2 | s3) !== 0;
}

/**
 * Derives a non-zero 4x32-bit initial `xoshiro128**` state from a deterministic numeric seed via SplitMix32.
 */
export function seedXoshiro128(seed: number | bigint): Xoshiro128State {
  let x = (typeof seed === 'bigint' ? Number(BigInt.asUintN(32, seed)) : seed) >>> 0;
  const out: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    x = (x + 0x9e3779b9) >>> 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    z = (z ^ (z >>> 16)) >>> 0;
    out.push(z);
  }
  if (((out[0] ?? 0) | (out[1] ?? 0) | (out[2] ?? 0) | (out[3] ?? 0)) === 0) {
    out[0] = 0x9e3779b9;
  }
  return [out[0] ?? 1, out[1] ?? 0, out[2] ?? 0, out[3] ?? 0];
}

/**
 * Pure step of `xoshiro128**` returning uniform `u in [0, 1)` and immutable next state.
 */
export function nextXoshiro128(state: Xoshiro128State): {
  readonly u: number;
  readonly rawUint32: number;
  readonly nextState: Xoshiro128State;
} {
  if (!isValidXoshiroState(state)) {
    throw new RangeError('INVALID_XOSHIRO128_STATE');
  }
  let s0 = state[0] >>> 0;
  let s1 = state[1] >>> 0;
  let s2 = state[2] >>> 0;
  let s3 = state[3] >>> 0;

  const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
  const t = (s1 << 9) >>> 0;

  s2 = (s2 ^ s0) >>> 0;
  s3 = (s3 ^ s1) >>> 0;
  s1 = (s1 ^ s2) >>> 0;
  s0 = (s0 ^ s3) >>> 0;
  s2 = (s2 ^ t) >>> 0;
  s3 = rotl32(s3, 11);

  return {
    u: result / 4_294_967_296,
    rawUint32: result,
    nextState: [s0, s1, s2, s3],
  };
}

function clampFloat(val: number, lo: number, hi: number): number {
  if (val < lo) return lo;
  if (val > hi) return hi;
  return val;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x;
}

function egcdBigInt(a: bigint, b: bigint): { readonly g: bigint; readonly x: bigint; readonly y: bigint } {
  if (b === 0n) {
    return a >= 0n ? { g: a, x: 1n, y: 0n } : { g: -a, x: -1n, y: 0n };
  }
  const sub = egcdBigInt(b, a % b);
  return {
    g: sub.g,
    x: sub.y,
    y: sub.x - (a / b) * sub.y,
  };
}

function solveBezoutCoefficients(coeffs: readonly bigint[]): {
  readonly gcd: bigint;
  readonly bezout: readonly bigint[];
} {
  const first = coeffs[0];
  if (first === undefined) {
    return { gcd: 0n, bezout: [] };
  }
  let g = first < 0n ? -first : first;
  const x: bigint[] = [first < 0n ? -1n : 1n];
  for (let i = 1; i < coeffs.length; i += 1) {
    const ci = coeffs[i] ?? 0n;
    const step = egcdBigInt(g, ci);
    g = step.g;
    for (let j = 0; j < x.length; j += 1) {
      x[j] = (x[j] ?? 0n) * step.x;
    }
    x.push(step.y);
  }
  return { gcd: g, bezout: x };
}

/**
 * Projects an exact `fillNetDebitMicros` back onto individual leg fills at legal ticks
 * such that `sum(sign_i * ratio_i * legFill_i) === fillNetDebitMicros` (`0n` error)
 * and every leg price is non-negative and aligned to its effective legal tick.
 */
export function projectComboNetDebitToLegFills(
  legs: readonly ValidatedNbboLeg[],
  fillNetDebitMicros: Micros,
  comboTickMicros?: Micros,
): readonly ProjectedLegFill[] | null {
  const n = legs.length;
  if (n < 1 || n > 4) {
    return null;
  }
  const effectiveComboTick =
    comboTickMicros ?? (n >= 2 ? DEFAULT_COMBO_OPRA_TICK_MICROS : (legs[0]?.minTickMicros ?? 10_000n));
  if (effectiveComboTick <= 0n) {
    return null;
  }

  const signs: bigint[] = [];
  const ratios: bigint[] = [];
  const ticks: bigint[] = [];
  const steps: bigint[] = [];
  const signedSteps: bigint[] = [];
  const prices: bigint[] = [];

  const pPassMicros = legs.reduce(
    (acc, leg) => acc + (leg.side === 'buy' ? BigInt(leg.ratioQty) * leg.bidMicros : -BigInt(leg.ratioQty) * leg.askMicros),
    0n,
  );
  const pNatMicros = legs.reduce(
    (acc, leg) => acc + (leg.side === 'buy' ? BigInt(leg.ratioQty) * leg.askMicros : -BigInt(leg.ratioQty) * leg.bidMicros),
    0n,
  );
  const wComboMicros = pNatMicros - pPassMicros;
  const isIntraNbbo =
    fillNetDebitMicros >= pPassMicros && fillNetDebitMicros <= pNatMicros && wComboMicros > 0n;

  for (const leg of legs) {
    const tick = n >= 2 && effectiveComboTick === DEFAULT_COMBO_OPRA_TICK_MICROS
      ? DEFAULT_COMBO_OPRA_TICK_MICROS
      : leg.minTickMicros;
    if (tick <= 0n) {
      return null;
    }
    const sign = leg.side === 'buy' ? 1n : -1n;
    const ratio = BigInt(leg.ratioQty);
    const step = ratio * tick;
    signs.push(sign);
    ratios.push(ratio);
    ticks.push(tick);
    steps.push(step);
    signedSteps.push(sign * step);

    if (isIntraNbbo) {
      const spread = leg.askMicros - leg.bidMicros;
      const alphaNum = fillNetDebitMicros - pPassMicros;
      const delta = (alphaNum * spread * 2n + wComboMicros) / (2n * wComboMicros);
      const rawTarget = leg.side === 'buy' ? leg.bidMicros + delta : leg.askMicros - delta;
      const snapped = roundToTickMicros(rawTarget, tick, 'NEAREST_HALF_EVEN');
      const clamped =
        snapped < leg.bidMicros ? leg.bidMicros : snapped > leg.askMicros ? leg.askMicros : snapped;
      prices.push(clamped);
    } else {
      // Outside [P_pass, P_nat] (e.g. STRICT_NATURAL +eps_slip): conservative natural anchor.
      const anchor = leg.side === 'buy' ? leg.askMicros : leg.bidMicros;
      prices.push(roundToTickMicros(anchor, tick, 'FLOOR'));
    }
  }

  const { gcd: latticeGcd, bezout } = solveBezoutCoefficients(signedSteps);
  if (latticeGcd <= 0n || fillNetDebitMicros % latticeGcd !== 0n) {
    return null;
  }

  const computeNet = (): bigint => {
    let total = 0n;
    for (let i = 0; i < n; i += 1) {
      total += (signs[i] ?? 1n) * (ratios[i] ?? 1n) * (prices[i] ?? 0n);
    }
    return total;
  };

  let residual = fillNetDebitMicros - computeNet();

  // Pass 0 (intra-NBBO): absorb rounding residual step-by-step strictly within [bp_i, ap_i].
  if (isIntraNbbo && residual !== 0n) {
    for (let preferNormalLegs = 0; preferNormalLegs < 2 && residual !== 0n; preferNormalLegs += 1) {
      let guard = 0;
      while (residual !== 0n && guard < 256) {
        guard += 1;
        let bestIdx = -1;
        let bestNextPrice = 0n;
        let bestAbsNext = residual < 0n ? -residual : residual;
        const absNow = bestAbsNext;

        for (let i = 0; i < n; i += 1) {
          const leg = legs[i];
          const sStep = signedSteps[i] ?? 0n;
          const tick = ticks[i] ?? 1n;
          if (leg === undefined || sStep === 0n) continue;
          if (
            preferNormalLegs === 0 &&
            leg.quoteQuality === 'ONE_SIDED_ZERO_BID' &&
            leg.side === 'sell'
          ) {
            continue;
          }
          const signDir = residual > 0n ? (sStep > 0n ? 1n : -1n) : sStep > 0n ? -1n : 1n;
          const nextPrice = (prices[i] ?? 0n) + signDir * tick;
          if (nextPrice < leg.bidMicros || nextPrice > leg.askMicros) continue;
          const nextRes = residual - signDir * sStep;
          const absNext = nextRes < 0n ? -nextRes : nextRes;
          if (absNext < absNow && (bestIdx === -1 || absNext < bestAbsNext)) {
            bestIdx = i;
            bestNextPrice = nextPrice;
            bestAbsNext = absNext;
          }
        }
        if (bestIdx === -1) break;
        prices[bestIdx] = bestNextPrice;
        residual = fillNetDebitMicros - computeNet();
      }
    }
  }

  // Pass 1: greedy bounded ticks on non-zero-bid / unit-divisible legs when residual remains outside [P_pass, P_nat]
  if (residual !== 0n) {
    const absRes = residual < 0n ? -residual : residual;
    // Try fast exact absorption on a single non-zero-bid unit leg when possible
    for (let pass = 0; pass < 2 && residual !== 0n; pass += 1) {
      for (let i = 0; i < n; i += 1) {
        const leg = legs[i];
        const sStep = signedSteps[i] ?? 0n;
        const tick = ticks[i] ?? 1n;
        if (leg === undefined || sStep === 0n) continue;
        if (pass === 0 && leg.quoteQuality === 'ONE_SIDED_ZERO_BID' && leg.side === 'sell') {
          continue;
        }
        if (residual % sStep === 0n) {
          const deltaTicks = residual / sStep;
          const candidate = (prices[i] ?? 0n) + deltaTicks * tick;
          const minBound = leg.bidMicros;
          const maxBound = leg.askMicros + (absRes > tick ? absRes : tick);
          if (candidate >= 0n && (pass === 1 || (candidate >= minBound && candidate <= maxBound))) {
            prices[i] = candidate;
            residual = fillNetDebitMicros - computeNet();
            break;
          }
        }
      }
    }
  }

  // Pass 2: if still non-zero (e.g., coprime non-unit ratios), distribute step-wise toward zero residual
  if (residual !== 0n) {
    let guard = 0;
    while (residual !== 0n && guard < 256) {
      guard += 1;
      let moved = false;
      for (let i = 0; i < n; i += 1) {
        const sStep = signedSteps[i] ?? 0n;
        const tick = ticks[i] ?? 1n;
        if (sStep === 0n) continue;
        const signDir = residual > 0n ? (sStep > 0n ? 1n : -1n) : sStep > 0n ? -1n : 1n;
        const nextPrice = (prices[i] ?? 0n) + signDir * tick;
        if (nextPrice < 0n) continue;
        const nextRes = residual - signDir * sStep;
        const absNow = residual < 0n ? -residual : residual;
        const absNext = nextRes < 0n ? -nextRes : nextRes;
        if (absNext < absNow) {
          prices[i] = nextPrice;
          residual = nextRes;
          moved = true;
          if (residual === 0n) break;
        }
      }
      if (!moved) break;
    }
  }

  // Pass 3: exact Bezout lattice correction for remaining residual
  residual = fillNetDebitMicros - computeNet();
  if (residual !== 0n) {
    const mult = residual / latticeGcd;
    for (let i = 0; i < n; i += 1) {
      const k = (bezout[i] ?? 0n) * mult;
      prices[i] = (prices[i] ?? 0n) + k * (ticks[i] ?? 1n);
    }
    // Ensure non-negativity across all legs without changing weighted sum
    const minNegativeIdx = (): number => prices.findIndex((p) => p < 0n);
    let fixGuard = 0;
    while (minNegativeIdx() !== -1 && fixGuard < 128) {
      fixGuard += 1;
      const negIdx = minNegativeIdx();
      const sNeg = signedSteps[negIdx] ?? 0n;
      const tNeg = ticks[negIdx] ?? 1n;
      let fixed = false;
      for (let j = 0; j < n; j += 1) {
        if (j === negIdx) continue;
        const sPos = signedSteps[j] ?? 0n;
        const tPos = ticks[j] ?? 1n;
        if (sPos === 0n || sNeg === 0n) continue;
        const gPair = gcdBigInt(sNeg, sPos);
        const absPos = (sPos < 0n ? -sPos : sPos) / gPair;
        // Shift prices[negIdx] up by absPos * tNeg; preserve sum by adjusting prices[j] by -(sNeg * absPos / sPos) * tPos
        const deltaNegSigned = sNeg * absPos;
        if (deltaNegSigned % sPos === 0n) {
          const deltaJ = -deltaNegSigned / sPos;
          if ((prices[j] ?? 0n) + deltaJ * tPos >= 0n) {
            const negPrice = prices[negIdx] ?? 0n;
            const kNeeded = (-negPrice + tNeg * absPos - 1n) / (tNeg * absPos);
            const shiftNeg = kNeeded > 0n ? kNeeded : 1n;
            const candidateJ = (prices[j] ?? 0n) + shiftNeg * deltaJ * tPos;
            if (candidateJ >= 0n) {
              prices[negIdx] = (prices[negIdx] ?? 0n) + shiftNeg * absPos * tNeg;
              prices[j] = candidateJ;
              fixed = true;
              break;
            }
          }
        }
      }
      if (!fixed) {
        return null;
      }
    }
  }

  if (computeNet() !== fillNetDebitMicros || prices.some((p) => p < 0n)) {
    return null;
  }

  return legs.map((leg, idx) => ({
    symbol: leg.symbol,
    side: leg.side,
    ratioQty: leg.ratioQty,
    fillPriceMicros: prices[idx] ?? 0n,
    minTickMicros: ticks[idx] ?? leg.minTickMicros,
  }));
}

/**
 * Evaluates anti-ping-pong retry counter `m` per `(orderId, revision)`.
 * `m` increments monotonically and ONLY resets to `1` when `revision > prevRevision`
 * or `alphaEff > bestAlphaEffSeen + 0.02`.
 */
export function advanceCobAttemptTracker(
  prevState: CobRetryTrackerState | null | undefined,
  orderId: string,
  revision: number,
  alphaEff: number,
): CobRetryTrackerState | null {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    return null;
  }
  if (prevState === undefined || prevState === null || prevState.orderId !== orderId) {
    return {
      orderId,
      revision,
      attemptCount: 1,
      bestAlphaEffSeen: alphaEff,
    };
  }
  if (revision < prevState.revision) {
    return null;
  }
  if (revision > prevState.revision || alphaEff > prevState.bestAlphaEffSeen + COB_ALPHA_RESET_IMPROVEMENT) {
    return {
      orderId,
      revision,
      attemptCount: 1,
      bestAlphaEffSeen: alphaEff,
    };
  }
  return {
    orderId,
    revision,
    attemptCount: prevState.attemptCount + 1,
    bestAlphaEffSeen: Math.max(prevState.bestAlphaEffSeen, alphaEff),
  };
}

function invalidCalibratedCob(
  reason: CobMatchFailureReason,
  rngState: Xoshiro128State,
  prevAttemptState: CobRetryTrackerState | null | undefined,
): CalibratedCobMatchResult {
  return {
    ok: false,
    reason,
    filled: false,
    deterministic: true,
    pFill: Number.NaN,
    alpha: Number.NaN,
    adverseDrift: Number.NaN,
    alphaEff: Number.NaN,
    x0: Number.NaN,
    attemptCount: prevAttemptState?.attemptCount ?? 0,
    drawU: null,
    nextRngState: rngState,
    nextAttemptState: prevAttemptState ?? null,
    fillQty: 0,
    fillNetDebitMicros: null,
    legFills: [],
  };
}

/**
 * Inflection point `x0` of the logistic fill-probability curve in `CALIBRATED_COB`.
 */
export function computeCobInflectionPointX0(
  legCount: 1 | 2 | 3 | 4,
  wRel: number,
  minLegTradeCount60s: number,
  remainingQty: number,
  qAvail: number,
): number {
  const lambdaLegs = COB_LAMBDA_LEGS[legCount];
  const sizeRatioExcess = Math.max(0.0, remainingQty / qAvail - 0.5);
  const rawX0 =
    0.5 +
    lambdaLegs +
    Math.min(0.18, 0.45 * wRel) -
    0.05 * Math.min(1.0, Math.log(1 + minLegTradeCount60s) / Math.log(21)) +
    0.08 * sizeRatioExcess;
  return clampFloat(rawX0, 0.45, 0.88);
}

/**
 * Pure calibrated COB probabilistic matching engine (`CALIBRATED_COB`) using deterministic `xoshiro128**`.
 */
export function evaluateCalibratedCobMatch(
  input: CalibratedCobMatchInput,
): CalibratedCobMatchResult {
  if (!isValidXoshiroState(input.rngState)) {
    return invalidCalibratedCob('INVALID_RNG_STATE', input.rngState, input.prevAttemptState);
  }
  if (!Number.isSafeInteger(input.remainingQty) || input.remainingQty <= 0) {
    return invalidCalibratedCob('INVALID_ORDER_QTY', input.rngState, input.prevAttemptState);
  }
  if (!input.nbbo.ok) {
    return invalidCalibratedCob('NBBO_REJECTED', input.rngState, input.prevAttemptState);
  }

  const nbbo = input.nbbo;
  const nu60 = input.minLegTradeCount60s ?? nbbo.minLegTradeCount60s;
  if (!Number.isFinite(nu60) || nu60 < 0) {
    return invalidCalibratedCob('INVALID_ACTIVITY_NU60', input.rngState, input.prevAttemptState);
  }

  const alpha = computeComboAlpha(nbbo, input.limitNetDebitMicros);
  let adverseDrift = 0;
  if (input.prevMidMicros !== undefined && input.prevMidMicros !== null) {
    const rawDiff = nbbo.pMidMicros - input.prevMidMicros;
    const posDiff = rawDiff > 0n ? Number(rawDiff) : 0;
    const denom = Math.max(10_000, Number(nbbo.wComboMicros));
    adverseDrift = Math.min(0.25, posDiff / denom);
  }
  const alphaEff = alpha - (COB_LATENCY_DELTA_0 + adverseDrift);

  const nextAttemptState = advanceCobAttemptTracker(
    input.prevAttemptState,
    input.orderId,
    input.revision,
    alphaEff,
  );
  if (nextAttemptState === null) {
    return invalidCalibratedCob('STALE_REVISION', input.rngState, input.prevAttemptState);
  }

  const nLegs = nbbo.legs.length as 1 | 2 | 3 | 4;

  if (alphaEff <= 0 || nbbo.qAvail <= 0) {
    return {
      ok: true,
      reason: null,
      filled: false,
      deterministic: true,
      pFill: 0.0,
      alpha,
      adverseDrift,
      alphaEff,
      x0: Number.NaN,
      attemptCount: nextAttemptState.attemptCount,
      drawU: null,
      nextRngState: input.rngState,
      nextAttemptState,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }

  const x0 = computeCobInflectionPointX0(
    nLegs,
    nbbo.wRel,
    nu60,
    input.remainingQty,
    nbbo.qAvail,
  );

  const m = nextAttemptState.attemptCount;
  const deterministicFull = alphaEff >= 1.0 && input.remainingQty <= nbbo.qAvail;
  const pFill = deterministicFull
    ? 1.0
    : (1 / (1 + Math.exp(-COB_LOGISTIC_K * (alphaEff - x0)))) *
      Math.exp(-COB_ATTEMPT_DECAY_RATE * (m - 1));

  let drawU: number | null = null;
  let nextRngState = input.rngState;
  let filled = deterministicFull;
  if (!deterministicFull && pFill > 0) {
    const step = nextXoshiro128(input.rngState);
    drawU = step.u;
    nextRngState = step.nextState;
    filled = step.u < pFill;
  }

  if (!filled) {
    return {
      ok: true,
      reason: null,
      filled: false,
      deterministic: deterministicFull || pFill === 0,
      pFill,
      alpha,
      adverseDrift,
      alphaEff,
      x0,
      attemptCount: m,
      drawU,
      nextRngState,
      nextAttemptState,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }

  const comboTick =
    input.comboTickMicros ??
    (nbbo.legs.length >= 2 ? DEFAULT_COMBO_OPRA_TICK_MICROS : (nbbo.legs[0]?.minTickMicros ?? 10_000n));
  if (comboTick <= 0n) {
    return invalidCalibratedCob('UNREPRESENTABLE_TICK', nextRngState, nextAttemptState);
  }
  const roundedLimit = roundToTickMicros(input.limitNetDebitMicros, comboTick, 'FLOOR');
  const fillNetDebitMicros = roundedLimit >= nbbo.pNatMicros ? nbbo.pNatMicros : roundedLimit;

  const legFills = projectComboNetDebitToLegFills(nbbo.legs, fillNetDebitMicros, comboTick);
  if (legFills === null) {
    return invalidCalibratedCob('UNREPRESENTABLE_TICK', nextRngState, nextAttemptState);
  }

  const capQty = Math.min(input.remainingQty, nbbo.qAvail);
  const fillQty =
    alphaEff >= x0
      ? capQty
      : Math.max(1, Math.min(capQty, Math.floor(capQty * clampFloat(alphaEff / x0, 0.25, 1.0))));

  return {
    ok: true,
    reason: null,
    filled: true,
    deterministic: deterministicFull,
    pFill,
    alpha,
    adverseDrift,
    alphaEff,
    x0,
    attemptCount: m,
    drawU,
    nextRngState,
    nextAttemptState,
    fillQty,
    fillNetDebitMicros,
    legFills,
  };
}

/**
 * Pure deterministic matching engine (`STRICT_NATURAL`): fills only when `Q_avail >= 1` and
 * `limitNetDebitMicros >= P_nat + eps_slip` (default `eps_slip = 10_000n * BigInt(N)`).
 */
export function evaluateStrictNaturalMatch(
  input: StrictNaturalMatchInput,
): StrictNaturalMatchResult {
  if (!Number.isSafeInteger(input.remainingQty) || input.remainingQty <= 0) {
    return {
      ok: false,
      reason: 'INVALID_ORDER_QTY',
      filled: false,
      thresholdNetDebitMicros: null,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }
  if (!input.nbbo.ok) {
    return {
      ok: false,
      reason: 'NBBO_REJECTED',
      filled: false,
      thresholdNetDebitMicros: null,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }

  const nbbo = input.nbbo;
  const epsSlip = input.epsSlipMicros ?? DEFAULT_COMBO_OPRA_TICK_MICROS * BigInt(nbbo.legs.length);
  if (epsSlip < 0n) {
    return {
      ok: false,
      reason: 'UNREPRESENTABLE_TICK',
      filled: false,
      thresholdNetDebitMicros: null,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }

  const thresholdNetDebitMicros = nbbo.pNatMicros + epsSlip;
  if (nbbo.qAvail < 1 || input.limitNetDebitMicros < thresholdNetDebitMicros) {
    return {
      ok: true,
      reason: null,
      filled: false,
      thresholdNetDebitMicros,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }

  const comboTick =
    input.comboTickMicros ??
    (nbbo.legs.length >= 2 ? DEFAULT_COMBO_OPRA_TICK_MICROS : (nbbo.legs[0]?.minTickMicros ?? 10_000n));
  const legFills = projectComboNetDebitToLegFills(nbbo.legs, thresholdNetDebitMicros, comboTick);
  if (legFills === null) {
    return {
      ok: false,
      reason: 'UNREPRESENTABLE_TICK',
      filled: false,
      thresholdNetDebitMicros,
      fillQty: 0,
      fillNetDebitMicros: null,
      legFills: [],
    };
  }

  return {
    ok: true,
    reason: null,
    filled: true,
    thresholdNetDebitMicros,
    fillQty: Math.min(input.remainingQty, nbbo.qAvail),
    fillNetDebitMicros: thresholdNetDebitMicros,
    legFills,
  };
}
