/** Diagnostics of a piecewise linear Q density in *price* coordinates.
 * Masses are dimensionless. First moments are in the same units as F.
 * A finite grid alone cannot establish a global martingale violation.
 */
export interface QTails {
  readonly leftMass: number;
  readonly rightMass: number;
  readonly leftMoment: number;
  readonly rightMoment: number;
}

export interface QDiagnostics {
  readonly support: 'FINITE_GRID' | 'GRID_WITH_MODEL_TAILS' | 'UNAVAILABLE';
  readonly forward: number;
  readonly strikes: readonly number[];
  readonly signedDensity: readonly number[];
  readonly positiveMass: number;
  /** Absolute integral of the negative part, including partial crossing cells. */
  readonly negativeMass: number;
  readonly signedMass: number;
  readonly firstMoment: number;
  /** Integral of |effective - original| before any normalization. */
  readonly repairL1: number;
  readonly effectiveMass: number;
  readonly gridMomentMinusForward: number;
  readonly tails: QTails | null;
  /** Grid quadrature plus analytic wings. Both residuals include discretization error. */
  readonly massError: number;
  readonly forwardError: number;
}

const unavailable: QDiagnostics = Object.freeze({
  support: 'UNAVAILABLE', forward: NaN, strikes: Object.freeze([]), signedDensity: Object.freeze([]),
  positiveMass: NaN, negativeMass: NaN, signedMass: NaN, firstMoment: NaN,
  repairL1: NaN, effectiveMass: NaN, gridMomentMinusForward: NaN,
  tails: null, massError: NaN, forwardError: NaN,
});

// Area below max(linear(u,v),0). Scale the crossing fraction to avoid u-v overflow.
function positiveArea(width: number, u: number, v: number): number {
  const high = Math.max(u,v);
  const low = Math.min(u,v);
  if (high <= 0) return 0;
  if (low >= 0) return width*(high/2+low/2);
  return width*(high/2)/(1-low/high);
}

export function diagnoseRiskNeutralGrid(
  strikes: readonly number[], signedDensity: readonly number[], forward: number,
  effective: readonly number[] = signedDensity, tails: QTails | null = null,
): QDiagnostics {
  const n = strikes.length;
  if (!Number.isFinite(forward) || forward <= 0 || n < 2 ||
      n !== signedDensity.length || n !== effective.length ||
      (tails && ![tails.leftMass,tails.rightMass,tails.leftMoment,tails.rightMoment].every(Number.isFinite)))
    return unavailable;
  let positiveMass = 0, negativeMass = 0, firstMoment = 0, repairL1 = 0, effectiveMass = 0;
  for (let i = 1; i < n; i++) {
    const l = strikes[i-1] ?? NaN, r = strikes[i] ?? NaN;
    const u = signedDensity[i-1] ?? NaN, v = signedDensity[i] ?? NaN;
    const a = effective[i-1] ?? NaN, b = effective[i] ?? NaN;
    if (!(l > 0 && r > l) || ![r,u,v,a,b].every(Number.isFinite)) return unavailable;
    const width = r-l;
    positiveMass += positiveArea(width,u,v);
    negativeMass += positiveArea(width,-u,-v);
    // Exact integral of K times the linear interpolant, not a trapezoid of K*q.
    firstMoment += width*((l/3+r/6)*u+(l/6+r/3)*v);
    repairL1 += positiveArea(width,a-u,b-v)+positiveArea(width,u-a,v-b);
    effectiveMass += width*(a/2+b/2);
  }
  const signedMass = positiveMass-negativeMass;
  const gridMomentMinusForward = firstMoment-forward;
  const massError = tails ? signedMass+tails.leftMass+tails.rightMass-1 : NaN;
  const forwardError = tails ? firstMoment+tails.leftMoment+tails.rightMoment-forward : NaN;
  if (![positiveMass,negativeMass,firstMoment,repairL1,effectiveMass,gridMomentMinusForward].every(Number.isFinite)
      || (tails && !(Number.isFinite(massError) && Number.isFinite(forwardError)))) return unavailable;
  return {
    support: tails ? 'GRID_WITH_MODEL_TAILS' : 'FINITE_GRID', forward,
    strikes: [...strikes], signedDensity: [...signedDensity], positiveMass, negativeMass,
    signedMass, firstMoment, repairL1, effectiveMass, gridMomentMinusForward,
    tails: tails ? { ...tails } : null, massError, forwardError,
  };
}
