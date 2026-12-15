import { priceAmericanCrrDiscrete } from '../options/american.js';

export type EarlyAssignmentRiskStatus = 'SAFE' | 'WARN' | 'CRITICAL_ASSIGNMENT_RISK' | 'UNAVAILABLE';

export interface EarlyAssignmentInput {
  readonly spot: number;
  readonly strike: number;
  readonly timeToExpiryYears: number;
  readonly dividendAmount: number;
  readonly riskFreeRate: number;
  readonly volatility: number;
  readonly dividendYield?: number;
  readonly timeToExDivYears?: number;
  readonly putAsk?: number | null;
  readonly putMidOrModel?: number | null;
  readonly crrSteps?: number;
}

export interface EarlyAssignmentEvaluation {
  readonly status: EarlyAssignmentRiskStatus;
  readonly preFilterTriggered: boolean;
  readonly putReferencePrice: number;
  readonly strikeCarryCost: number;
  readonly holdComparisonValue: number;
  readonly dividendNetAdvantage: number;
  readonly crrTheoreticalPrice: number;
  readonly crrExtrinsicBeforeDiv: number;
  readonly crrConfirmsEarlyExercise: boolean;
}

function unavailableResult(): EarlyAssignmentEvaluation {
  return {
    status: 'UNAVAILABLE',
    preFilterTriggered: false,
    putReferencePrice: Number.NaN,
    strikeCarryCost: Number.NaN,
    holdComparisonValue: Number.NaN,
    dividendNetAdvantage: Number.NaN,
    crrTheoreticalPrice: Number.NaN,
    crrExtrinsicBeforeDiv: Number.NaN,
    crrConfirmsEarlyExercise: false,
  };
}

function isFinitePositive(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isFiniteNonNegative(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Pure T-1 ex-dividend early-assignment detector combining the parity/dividend condition
 * (`putValue + K * (1 - exp(-r * T)) < D`) with the discrete-dividend CRR lattice
 * from `src/core/options/american.ts`.
 *
 * Uses `min(putAsk, putMidOrModel)` when both are present, or falls back to the discrete CRR Put
 * on `spot - dividendAmount` when market quotes are absent. Never injects silent `0` fallbacks.
 */
export function evaluateEarlyAssignmentExDivRisk(
  input: EarlyAssignmentInput,
): EarlyAssignmentEvaluation {
  if (
    !isFinitePositive(input.spot) ||
    !isFinitePositive(input.strike) ||
    !isFinitePositive(input.timeToExpiryYears) ||
    !isFiniteNonNegative(input.dividendAmount) ||
    !Number.isFinite(input.riskFreeRate) ||
    !isFinitePositive(input.volatility)
  ) {
    return unavailableResult();
  }

  const dividendYield = input.dividendYield ?? 0;
  if (!Number.isFinite(dividendYield) || dividendYield < 0) {
    return unavailableResult();
  }

  const timeToExDiv =
    input.timeToExDivYears ?? Math.min(1e-5, input.timeToExpiryYears / 1_000);
  if (
    !Number.isFinite(timeToExDiv) ||
    timeToExDiv <= 0 ||
    timeToExDiv > input.timeToExpiryYears
  ) {
    return unavailableResult();
  }

  const crrSteps = input.crrSteps ?? 200;
  const crrCallPrice = priceAmericanCrrDiscrete({
    contractType: 'call',
    spot: input.spot,
    strike: input.strike,
    timeToExpiry: input.timeToExpiryYears,
    rate: input.riskFreeRate,
    dividendYield,
    volatility: input.volatility,
    discreteDividends: [{ time: timeToExDiv, amount: input.dividendAmount }],
    steps: crrSteps,
  });

  if (!Number.isFinite(crrCallPrice)) {
    return unavailableResult();
  }

  const hasPutAsk = isFiniteNonNegative(input.putAsk);
  const hasPutMidOrModel = isFiniteNonNegative(input.putMidOrModel);

  let putReferencePrice: number;
  if (hasPutAsk && hasPutMidOrModel) {
    putReferencePrice = Math.min(input.putAsk, input.putMidOrModel);
  } else if (hasPutAsk) {
    putReferencePrice = input.putAsk;
  } else if (hasPutMidOrModel) {
    putReferencePrice = input.putMidOrModel;
  } else {
    const exDivSpot = input.spot - input.dividendAmount;
    if (!isFinitePositive(exDivSpot)) {
      return unavailableResult();
    }
    putReferencePrice = priceAmericanCrrDiscrete({
      contractType: 'put',
      spot: exDivSpot,
      strike: input.strike,
      timeToExpiry: input.timeToExpiryYears,
      rate: input.riskFreeRate,
      dividendYield,
      volatility: input.volatility,
      discreteDividends: [],
      steps: crrSteps,
    });
  }

  if (!Number.isFinite(putReferencePrice) || putReferencePrice < 0) {
    return unavailableResult();
  }

  const strikeCarryCost = input.strike * (1 - Math.exp(-input.riskFreeRate * input.timeToExpiryYears));
  const holdComparisonValue = putReferencePrice + strikeCarryCost;
  const dividendNetAdvantage = input.dividendAmount - holdComparisonValue;
  const preFilterTriggered = holdComparisonValue < 1.5 * input.dividendAmount;

  let status: EarlyAssignmentRiskStatus;
  if (holdComparisonValue < input.dividendAmount) {
    status = 'CRITICAL_ASSIGNMENT_RISK';
  } else if (holdComparisonValue < 1.25 * input.dividendAmount) {
    status = 'WARN';
  } else {
    status = 'SAFE';
  }

  const intrinsicBeforeDiv = Math.max(0, input.spot - input.strike);
  const crrExtrinsicBeforeDiv = crrCallPrice - intrinsicBeforeDiv;
  const crrConfirmsEarlyExercise = crrExtrinsicBeforeDiv <= 1e-6 && input.spot > input.strike;

  return {
    status,
    preFilterTriggered,
    putReferencePrice,
    strikeCarryCost,
    holdComparisonValue,
    dividendNetAdvantage,
    crrTheoreticalPrice: crrCallPrice,
    crrExtrinsicBeforeDiv,
    crrConfirmsEarlyExercise,
  };
}
