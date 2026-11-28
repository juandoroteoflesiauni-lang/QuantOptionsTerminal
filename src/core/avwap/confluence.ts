import { greeksBsm } from '../options/blackScholes.js';
import type {
  AvwapAlignedLevel,
  AvwapAlignedLevelType,
  AvwapConfluenceInput,
  AvwapDegradationFlag,
  AvwapGammaRegime,
  AvwapPolarity,
  AvwapSpatialKernels,
  AvwapVolRegime,
  ComputedAvwapConfluenceContext,
  InstitutionalVannaCharmInput,
  InstitutionalVannaCharmResult,
} from './types.js';

function clamp(val: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, val));
}

function isPositiveFinite(x: number | null | undefined): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

/**
 * Spatial ATR Gaussian kernel: `K(delta) = exp(-delta^2 / (2 * sigmaAtr^2))` with default `sigmaAtr = 0.35`.
 * Returns `NaN` when `avwapPrice` or `atr14` is invalid, and `0` when the structural level is absent.
 */
export function atrGaussianKernel(
  avwapPrice: number,
  levelPrice: number | null | undefined,
  atr14: number,
  sigmaAtr = 0.35,
): number {
  if (!isPositiveFinite(avwapPrice) || !isPositiveFinite(atr14)) {
    return Number.NaN;
  }
  if (!Number.isFinite(sigmaAtr) || sigmaAtr <= 0) {
    throw new RangeError(`sigmaAtr must be > 0, got ${String(sigmaAtr)}`);
  }
  if (!isPositiveFinite(levelPrice)) {
    return 0;
  }
  const delta = Math.abs(avwapPrice - levelPrice) / atr14;
  return Math.exp(-(delta * delta) / (2 * sigmaAtr * sigmaAtr));
}

/**
 * Continuous Net GEX normalization: `g = tanh(NetGEX / G_0)` with `G_0 = 0.01 * DollarVol_20d`.
 */
export function normalizeNetGex(
  netGex: number | null | undefined,
  dollarVol20d: number,
): Readonly<{ g: number; g0: number }> {
  if (!isPositiveFinite(dollarVol20d)) {
    return { g: Number.NaN, g0: Number.NaN };
  }
  const g0 = 0.01 * dollarVol20d;
  if (netGex === null || netGex === undefined || !Number.isFinite(netGex)) {
    return { g: Number.NaN, g0 };
  }
  return { g: Math.tanh(netGex / g0), g0 };
}

export function classifyVolatilityRegime(
  spyIv30dDec: number | null | undefined,
): AvwapVolRegime {
  if (!isPositiveFinite(spyIv30dDec)) {
    return 'UNKNOWN';
  }
  if (spyIv30dDec < 0.15) {
    return 'LOW_VOL_CHOP';
  }
  if (spyIv30dDec <= 0.25) {
    return 'MID_VOL';
  }
  return 'HIGH_VOL_TREND';
}

export function classifyGammaRegime(g: number): AvwapGammaRegime {
  if (!Number.isFinite(g)) {
    return 'UNKNOWN';
  }
  if (g > 1e-9) {
    return 'POSITIVE_GAMMA';
  }
  if (g < -1e-9) {
    return 'NEGATIVE_GAMMA';
  }
  return 'NEUTRAL';
}

function emptySpatialKernels(): AvwapSpatialKernels {
  return {
    callWall: Number.NaN,
    putWall: Number.NaN,
    zeroGamma: Number.NaN,
    vpPoc: Number.NaN,
    vpVah: Number.NaN,
    vpVal: Number.NaN,
    vpHvnMax: Number.NaN,
    vpLvnMax: Number.NaN,
  };
}

const W_BOUNCE_WALLS = 0.4;
const W_BOUNCE_VP_HARD_MAX = 0.35;
const W_BOUNCE_CVD_ABS = 0.25;
const W_SYSTEM_BOUNCE = W_BOUNCE_WALLS + W_BOUNCE_VP_HARD_MAX + W_BOUNCE_CVD_ABS;

const W_BREAKOUT_ZERO_GAMMA = 0.35;
const W_BREAKOUT_VP_LVN = 0.25;
const W_BREAKOUT_RVOL = 0.25;
const W_BREAKOUT_CVD_DIR = 0.15;
const W_SYSTEM_BREAKOUT =
  W_BREAKOUT_ZERO_GAMMA + W_BREAKOUT_VP_LVN + W_BREAKOUT_RVOL + W_BREAKOUT_CVD_DIR;

function cleanUnitCoverage(num: number, den: number): number {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
    return Number.NaN;
  }
  const raw = num / den;
  if (raw < 0 && raw >= -1e-12) {
    return 0;
  }
  if (raw > 1 && raw <= 1 + 1e-12) {
    return 1;
  }
  return raw;
}

function maxFinitePair(a: number, b: number): number {
  if (Number.isFinite(a) && Number.isFinite(b)) {
    return Math.max(a, b);
  }
  if (Number.isFinite(a)) {
    return a;
  }
  if (Number.isFinite(b)) {
    return b;
  }
  return Number.NaN;
}

/**
 * Evaluates BounceConfluence and BreakoutConfluence `[0..100]` with:
 * - Independent applicability-adjusted denominators (`W_applicable,bounce`, `W_applicable,breakout`)
 * - Symmetric `NEUTRAL` polarity by default (no implicit `LONG` bias)
 * - `sigmaHybrid > 0` band evaluation (`±2σ`, `±2.5σ`) decoupled from bounce/breakout score numerators
 */
export function computeConfluenceContext(
  input: AvwapConfluenceInput,
): ComputedAvwapConfluenceContext {
  const polarity: AvwapPolarity = input.polarity ?? 'NEUTRAL';
  const derivativesSupported = input.derivativesSupported !== false;
  const hasEligibleAnchor = input.hasEligibleAnchor !== false;
  const extraFlags = input.extraDegradationFlags ?? [];
  const baseFlags = [...new Set(extraFlags)].sort();

  const wApplicableBounce = derivativesSupported
    ? W_SYSTEM_BOUNCE
    : W_SYSTEM_BOUNCE - W_BOUNCE_WALLS;
  const wApplicableBreakout = derivativesSupported
    ? W_SYSTEM_BREAKOUT
    : W_SYSTEM_BREAKOUT - W_BREAKOUT_ZERO_GAMMA;

  if (!isPositiveFinite(input.avwapPrice) || !isPositiveFinite(input.atr14)) {
    return {
      role: 'INSTITUTIONAL_CONTEXT_ONLY',
      polarity,
      derivativesSupported,
      wApplicableBounce,
      wApplicableBreakout,
      wObservedBounce: 0,
      wObservedBreakout: 0,
      bounceApplicableCoverage: Number.NaN,
      bounceSystemCoverage: Number.NaN,
      breakoutApplicableCoverage: Number.NaN,
      breakoutSystemCoverage: Number.NaN,
      bounceConfluenceScore: Number.NaN,
      breakoutConfluenceScore: Number.NaN,
      netGexNormalizedG: Number.NaN,
      g0DollarVolScale: Number.NaN,
      gammaRegime: 'UNKNOWN',
      volRegime: classifyVolatilityRegime(input.spyIv30dDec),
      meanReversionContextActive: false,
      alignedLevels: [],
      spatialKernels: emptySpatialKernels(),
      hazardFlags: [],
      flags: baseFlags,
      bounceMultiplier: Number.NaN,
      breakoutMultiplier: Number.NaN,
    };
  }

  const effCallWall = derivativesSupported && isPositiveFinite(input.callWall) ? input.callWall : null;
  const effPutWall = derivativesSupported && isPositiveFinite(input.putWall) ? input.putWall : null;
  const effZeroGamma = derivativesSupported && isPositiveFinite(input.zeroGamma) ? input.zeroGamma : null;
  const effNetGex = derivativesSupported ? input.netGex : null;
  const effContango = derivativesSupported ? input.contango : null;

  const hasCw = effCallWall !== null;
  const hasPw = effPutWall !== null;
  const hasZg = effZeroGamma !== null;

  const kCw = atrGaussianKernel(input.avwapPrice, effCallWall, input.atr14);
  const kPw = atrGaussianKernel(input.avwapPrice, effPutWall, input.atr14);
  const wallsObserved = derivativesSupported && (hasCw || hasPw);

  let kWall = 0;
  if (wallsObserved) {
    const kCwValid = hasCw ? kCw : Number.NaN;
    const kPwValid = hasPw ? kPw : Number.NaN;
    if (polarity === 'LONG' && hasPw && kPw > 0) {
      kWall = Math.max(kPw, 0.85 * (hasCw ? kCw : 0));
    } else if (polarity === 'SHORT' && hasCw && kCw > 0) {
      kWall = Math.max(kCw, 0.85 * (hasPw ? kPw : 0));
    } else {
      kWall = maxFinitePair(kCwValid, kPwValid);
    }
  }

  const effVpPoc = isPositiveFinite(input.vpPoc) ? input.vpPoc : null;
  const effVpVah = isPositiveFinite(input.vpVah) ? input.vpVah : null;
  const effVpVal = isPositiveFinite(input.vpVal) ? input.vpVal : null;
  const validHvns = (input.vpHvns ?? []).filter((lv): lv is number => isPositiveFinite(lv));
  const validLvns = (input.vpLvns ?? []).filter((lv): lv is number => isPositiveFinite(lv));

  const kPoc = atrGaussianKernel(input.avwapPrice, effVpPoc, input.atr14);
  const kVah = atrGaussianKernel(input.avwapPrice, effVpVah, input.atr14);
  const kVal = atrGaussianKernel(input.avwapPrice, effVpVal, input.atr14);
  let kHvn = 0;
  for (const lv of validHvns) {
    kHvn = Math.max(kHvn, atrGaussianKernel(input.avwapPrice, lv, input.atr14));
  }
  const kVpBounce = Math.max(kPoc, kVah, kVal, kHvn);
  const vpBounceObserved =
    effVpPoc !== null || effVpVah !== null || effVpVal !== null || validHvns.length > 0;

  const cvdAbsObserved =
    input.cvdAbsorptionScore !== undefined &&
    input.cvdAbsorptionScore !== null &&
    Number.isFinite(input.cvdAbsorptionScore);
  const cvdAbs = cvdAbsObserved ? clamp(input.cvdAbsorptionScore, 0, 1) : Number.NaN;

  let wObservedBounce = 0;
  let bNum = 0;
  if (wallsObserved && Number.isFinite(kWall)) {
    wObservedBounce += W_BOUNCE_WALLS;
    bNum += W_BOUNCE_WALLS * kWall;
  }
  if (vpBounceObserved) {
    wObservedBounce += W_BOUNCE_VP_HARD_MAX;
    bNum += W_BOUNCE_VP_HARD_MAX * kVpBounce;
  }
  if (cvdAbsObserved && Number.isFinite(cvdAbs)) {
    wObservedBounce += W_BOUNCE_CVD_ABS;
    bNum += W_BOUNCE_CVD_ABS * cvdAbs;
  }
  const baseBounce = wApplicableBounce > 0 ? 100 * (bNum / wApplicableBounce) : Number.NaN;

  const kZg = atrGaussianKernel(input.avwapPrice, effZeroGamma, input.atr14);
  let kLvn = 0;
  for (const lv of validLvns) {
    kLvn = Math.max(kLvn, atrGaussianKernel(input.avwapPrice, lv, input.atr14));
  }
  const vpLvnObserved = validLvns.length > 0;

  const rvolObserved =
    input.bucketRvolZ !== undefined &&
    input.bucketRvolZ !== null &&
    Number.isFinite(input.bucketRvolZ);
  const rvolNorm = rvolObserved
    ? clamp(Math.max(0, input.bucketRvolZ) / 3, 0, 1)
    : Number.NaN;

  const cvdDirObserved =
    input.cvdDirectionalAlignment !== undefined &&
    input.cvdDirectionalAlignment !== null &&
    Number.isFinite(input.cvdDirectionalAlignment);
  const cvdDir = cvdDirObserved
    ? clamp(input.cvdDirectionalAlignment, 0, 1)
    : Number.NaN;

  let wObservedBreakout = 0;
  let boNum = 0;
  if (derivativesSupported && hasZg) {
    wObservedBreakout += W_BREAKOUT_ZERO_GAMMA;
    boNum += W_BREAKOUT_ZERO_GAMMA * kZg;
  }
  if (vpLvnObserved) {
    wObservedBreakout += W_BREAKOUT_VP_LVN;
    boNum += W_BREAKOUT_VP_LVN * kLvn;
  }
  if (rvolObserved && Number.isFinite(rvolNorm)) {
    wObservedBreakout += W_BREAKOUT_RVOL;
    boNum += W_BREAKOUT_RVOL * rvolNorm;
  }
  if (cvdDirObserved && Number.isFinite(cvdDir)) {
    wObservedBreakout += W_BREAKOUT_CVD_DIR;
    boNum += W_BREAKOUT_CVD_DIR * cvdDir;
  }
  const baseBreakout = wApplicableBreakout > 0 ? 100 * (boNum / wApplicableBreakout) : Number.NaN;

  const { g, g0 } = normalizeNetGex(effNetGex, input.dollarVol20d);
  const gammaRegime = classifyGammaRegime(g);
  const volRegime = classifyVolatilityRegime(input.spyIv30dDec);
  const contangoPos =
    effContango !== undefined &&
    effContango !== null &&
    Number.isFinite(effContango) &&
    effContango > 0;

  const hazardFlags: AvwapDegradationFlag[] = [];
  let bounceMultiplier = 1;
  let breakoutMultiplier = 1;
  if (Number.isFinite(g)) {
    if (g >= 0) {
      bounceMultiplier = 1 + 0.25 * g + (g > 0 && contangoPos ? 0.05 : 0);
      breakoutMultiplier = Math.max(0.5, 1 - 0.25 * g);
    } else {
      bounceMultiplier = Math.max(0.35, 1 - 0.45 * -g);
      breakoutMultiplier = 1 + 0.3 * -g;
      if (g < -0.3) {
        hazardFlags.push('SHORT_GAMMA_BOUNCE_HAZARD');
      }
    }
  }

  const bounceConfluenceScore = Number.isFinite(baseBounce)
    ? clamp(baseBounce * bounceMultiplier, 0, 100)
    : Number.NaN;
  const breakoutConfluenceScore = Number.isFinite(baseBreakout)
    ? clamp(baseBreakout * breakoutMultiplier, 0, 100)
    : Number.NaN;

  const bounceApplicableCoverage = cleanUnitCoverage(wObservedBounce, wApplicableBounce);
  const bounceSystemCoverage = cleanUnitCoverage(wObservedBounce, W_SYSTEM_BOUNCE);
  const breakoutApplicableCoverage = cleanUnitCoverage(wObservedBreakout, wApplicableBreakout);
  const breakoutSystemCoverage = cleanUnitCoverage(wObservedBreakout, W_SYSTEM_BREAKOUT);

  let meanReversionContextActive = false;
  if (hasEligibleAnchor && gammaRegime === 'POSITIVE_GAMMA' && contangoPos) {
    const refPrices = [input.avwapPrice];
    if (
      input.sigmaHybrid !== undefined &&
      input.sigmaHybrid !== null &&
      Number.isFinite(input.sigmaHybrid) &&
      input.sigmaHybrid > 0
    ) {
      const sh = input.sigmaHybrid;
      refPrices.push(
        input.avwapPrice + 2 * sh,
        input.avwapPrice - 2 * sh,
        input.avwapPrice + 2.5 * sh,
        input.avwapPrice - 2.5 * sh,
      );
    }

    const targetLevels: number[] = [];
    if (effCallWall !== null) targetLevels.push(effCallWall);
    if (effPutWall !== null) targetLevels.push(effPutWall);
    if (effVpVah !== null) targetLevels.push(effVpVah);
    if (effVpVal !== null) targetLevels.push(effVpVal);

    const maxDistAbs = 0.25 * input.atr14;
    for (const rp of refPrices) {
      for (const lv of targetLevels) {
        if (Math.abs(lv - rp) <= maxDistAbs) {
          meanReversionContextActive = true;
          break;
        }
      }
      if (meanReversionContextActive) {
        break;
      }
    }
  }

  const alignedLevels: AvwapAlignedLevel[] = [];
  const pushAligned = (levelType: AvwapAlignedLevelType, price: number | null | undefined): void => {
    if (!isPositiveFinite(price)) {
      return;
    }
    const distanceAtr = Math.abs(input.avwapPrice - price) / input.atr14;
    const kernelWeight = atrGaussianKernel(input.avwapPrice, price, input.atr14);
    alignedLevels.push({ levelType, price, distanceAtr, kernelWeight });
  };

  if (derivativesSupported) {
    pushAligned('CALL_WALL', effCallWall);
    pushAligned('PUT_WALL', effPutWall);
    pushAligned('ZERO_GAMMA', effZeroGamma);
  }
  pushAligned('VP_POC', effVpPoc);
  pushAligned('VP_VAH', effVpVah);
  pushAligned('VP_VAL', effVpVal);
  for (const hvn of validHvns) {
    pushAligned('VP_HVN', hvn);
  }
  for (const lvn of validLvns) {
    pushAligned('VP_LVN', lvn);
  }
  alignedLevels.sort((a, b) => b.kernelWeight - a.kernelWeight);

  const flags = [...new Set<AvwapDegradationFlag>([...extraFlags, ...hazardFlags])].sort();
  return {
    role: 'INSTITUTIONAL_CONTEXT_ONLY',
    polarity,
    derivativesSupported,
    wApplicableBounce,
    wApplicableBreakout,
    wObservedBounce,
    wObservedBreakout,
    bounceApplicableCoverage,
    bounceSystemCoverage,
    breakoutApplicableCoverage,
    breakoutSystemCoverage,
    bounceConfluenceScore,
    breakoutConfluenceScore,
    netGexNormalizedG: g,
    g0DollarVolScale: g0,
    gammaRegime,
    volRegime,
    meanReversionContextActive,
    alignedLevels,
    spatialKernels: {
      callWall: kCw,
      putWall: kPw,
      zeroGamma: kZg,
      vpPoc: kPoc,
      vpVah: kVah,
      vpVal: kVal,
      vpHvnMax: kHvn,
      vpLvnMax: kLvn,
    },
    hazardFlags,
    flags,
    bounceMultiplier,
    breakoutMultiplier,
  };
}

/**
 * Wrapper around `greeksBsm` from `src/core/options/blackScholes.ts` (note: `src/core/blackScholes.ts`
 * does not exist in this repository; BSM lives in `src/core/options/blackScholes.ts`).
 *
 * Sign & Unit Parity Audit vs. `research/avwap_oracle` (`avwap_phase2_golden_fixtures.json`):
 * - `timeToExpiry = dteDays / 365` (ACT/365)
 * - `dividendYield = riskFree - residualRate` (`residualRate` represents continuous carry `b = r - q`)
 * - `vanna`: `greeksBsm.vanna` equals `-exp(-qT) * phi(d1) * (d2 / sigma)` (`dDelta/dSigma`),
 *   matching the research oracle in both **sign** and **unit (+1.00 vol)** verbatim.
 * - `charm`: `greeksBsm.charm` equals `-dDelta/dT` (`+dDelta/dt_cal`), annualized per calendar year
 *   (`yr^-1`), matching `bsm_second_order_greeks.charm` in both **sign** and **annualized unit**.
 *   `charmDaily = greeksBsm.charm / 365` exposes calendar daily decay directly (`charm_daily`).
 */
export function computeInstitutionalVannaCharm(
  input: InstitutionalVannaCharmInput,
): InstitutionalVannaCharmResult {
  const residualRate = input.residualRate ?? 0;
  const contractType = input.contractType ?? 'call';

  if (
    !isPositiveFinite(input.spot) ||
    !isPositiveFinite(input.strike) ||
    !isPositiveFinite(input.dteDays) ||
    !isPositiveFinite(input.smvVol) ||
    !Number.isFinite(input.riskFree) ||
    !Number.isFinite(residualRate)
  ) {
    return {
      contractType,
      spot: input.spot,
      strike: input.strike,
      dteDays: input.dteDays,
      timeToExpiryYears: Number.NaN,
      smvVol: input.smvVol,
      riskFree: input.riskFree,
      residualRate,
      dividendYieldQ: Number.NaN,
      d1: Number.NaN,
      d2: Number.NaN,
      price: Number.NaN,
      delta: Number.NaN,
      gamma: Number.NaN,
      vega: Number.NaN,
      vanna: Number.NaN,
      charm: Number.NaN,
      charmDaily: Number.NaN,
    };
  }

  const timeToExpiry = input.dteDays / 365;
  const dividendYield = input.riskFree - residualRate;
  const greeks = greeksBsm({
    spot: input.spot,
    strike: input.strike,
    timeToExpiry,
    rate: input.riskFree,
    dividendYield,
    volatility: input.smvVol,
    contractType,
  });

  const volSqrtT = input.smvVol * Math.sqrt(timeToExpiry);
  const d1 =
    (Math.log(input.spot / input.strike) +
      (residualRate + 0.5 * input.smvVol * input.smvVol) * timeToExpiry) /
    volSqrtT;
  const d2 = d1 - volSqrtT;

  return {
    contractType,
    spot: input.spot,
    strike: input.strike,
    dteDays: input.dteDays,
    timeToExpiryYears: timeToExpiry,
    smvVol: input.smvVol,
    riskFree: input.riskFree,
    residualRate,
    dividendYieldQ: dividendYield,
    d1,
    d2,
    price: greeks.price,
    delta: greeks.delta,
    gamma: greeks.gamma,
    vega: greeks.vega,
    vanna: greeks.vanna,
    charm: greeks.charm,
    charmDaily: greeks.charm / 365,
  };
}
