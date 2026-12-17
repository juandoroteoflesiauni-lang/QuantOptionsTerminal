import {
  DEFAULT_CRR_STEPS,
  greeksAmericanFiniteDiffOrAnalytical,
  priceAmericanCrrDiscrete,
  type DiscreteCashDividend,
} from '../options/american.js';
import { greeksBsm } from '../options/blackScholes.js';
import type { OptionGreeksResult } from '../options/types.js';

export const PORTFOLIO_GREEKS_UNITS = Object.freeze({
  netDeltaShares: 'SHARES',
  spyBetaWeightedDelta: 'SPY_EQUIVALENT_SHARES',
  netGammaDollarsPer1Pct: 'USD_PER_1PCT_SPOT_MOVE',
  netThetaDollarsPerDay: 'USD_PER_DAY',
  netVegaDollarsPer1VolPt: 'USD_PER_1PCT_IV_MOVE',
  netVannaDollarsPer1VolPt: 'USD_DELTA_PER_1PCT_IV_MOVE',
  netCharmDollarsPerDay: 'USD_DELTA_PER_DAY',
} as const);

export interface PortfolioPositionGreeksInput {
  readonly id: string;
  readonly assetClass: 'US_OPTION' | 'US_EQUITY';
  readonly symbol: string;
  readonly underlying: string;
  readonly signedQty: number;
  readonly multiplier: number;
  readonly spot: number;
  readonly betaToSpy?: number | null;
  readonly strike?: number;
  readonly timeToExpiryYears?: number;
  readonly rate?: number;
  readonly dividendYield?: number;
  readonly iv?: number;
  readonly optionType?: 'call' | 'put';
  readonly exerciseStyle?: 'AMERICAN' | 'EUROPEAN';
  readonly discreteDividends?: readonly DiscreteCashDividend[];
  readonly crrSteps?: number;
}

export interface ComputePortfolioGreeksInput {
  readonly spySpot: number | null | undefined;
  readonly positions: readonly PortfolioPositionGreeksInput[];
}

export interface PortfolioPositionGreeksBreakdown {
  readonly id: string;
  readonly assetClass: 'US_OPTION' | 'US_EQUITY';
  readonly symbol: string;
  readonly underlying: string;
  readonly signedQty: number;
  readonly multiplier: number;
  readonly status: 'OK' | 'UNAVAILABLE';
  readonly model: 'EQUITY_SPOT' | 'BSM_EUROPEAN' | 'AMERICAN_BS2002_FD' | 'AMERICAN_CRR_DISCRETE_FD' | 'UNAVAILABLE';
  readonly deltaShares: number;
  readonly spyBetaWeightedDelta: number;
  readonly gammaDollarsPer1Pct: number;
  readonly thetaDollarsPerDay: number;
  readonly vegaDollarsPer1VolPt: number;
  readonly vannaDollarsPer1VolPt: number;
  readonly charmDollarsPerDay: number;
  readonly unitGreeks: OptionGreeksResult | null;
}

export interface PortfolioGreeksSummary {
  readonly netDeltaShares: number;
  readonly spyBetaWeightedDelta: number;
  readonly netGammaDollarsPer1Pct: number;
  readonly netThetaDollarsPerDay: number;
  readonly netVegaDollarsPer1VolPt: number;
  readonly netVannaDollarsPer1VolPt: number;
  readonly netCharmDollarsPerDay: number;
  readonly coveredLegs: number;
  readonly totalLegs: number;
  readonly units: typeof PORTFOLIO_GREEKS_UNITS;
  readonly positions: readonly PortfolioPositionGreeksBreakdown[];
}

const FD_SPOT_REL_STEP = 1e-4;
const FD_VOL_REL_STEP = 1e-4;
const FD_TIME_STEP = 1e-4;
const FD_RATE_STEP = 1e-4;

function isPosFinite(v: number | undefined | null): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isFiniteNum(v: number | undefined | null): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function resolveSpotStep(spot: number, timeToExpiry: number, volatility: number): number {
  if (timeToExpiry <= 7 / 365) {
    return Math.min(
      spot * 0.005,
      Math.max(spot * 0.0005, 0.1 * spot * volatility * Math.sqrt(Math.max(timeToExpiry, 1e-6))),
    );
  }
  return spot * FD_SPOT_REL_STEP;
}

function evaluateCrrDiscreteFdGreeks(
  spot: number,
  strike: number,
  timeToExpiry: number,
  rate: number,
  dividendYield: number,
  volatility: number,
  contractType: 'call' | 'put',
  discreteDividends: readonly DiscreteCashDividend[],
  steps: number,
): OptionGreeksResult | null {
  const dS = resolveSpotStep(spot, timeToExpiry, volatility);
  const dSig = Math.min(volatility * FD_VOL_REL_STEP, 0.25 * volatility);
  const activeDividends = discreteDividends.filter((d) => d.time > 0 && d.time <= timeToExpiry);
  let minDivTime = Number.POSITIVE_INFINITY;
  for (const div of activeDividends) {
    if (div.time < minDivTime) {
      minDivTime = div.time;
    }
  }
  const useBackwardTimeStep = minDivTime <= 1e-7;
  const dT = useBackwardTimeStep
    ? Math.min(FD_TIME_STEP, 0.25 * timeToExpiry)
    : Number.isFinite(minDivTime)
      ? Math.min(FD_TIME_STEP, 0.25 * timeToExpiry, 0.5 * minDivTime)
      : Math.min(FD_TIME_STEP, 0.25 * timeToExpiry);
  const dR = FD_RATE_STEP;

  if (
    !isPosFinite(dS) ||
    !isPosFinite(dSig) ||
    !isPosFinite(dT) ||
    spot - dS <= 0 ||
    volatility - dSig <= 0 ||
    (!useBackwardTimeStep && timeToExpiry - dT <= 0)
  ) {
    return null;
  }

  const shiftDividends = (dtRemaining: number, tEval: number): readonly DiscreteCashDividend[] =>
    activeDividends.map((d) => ({
      amount: d.amount,
      time: Math.min(tEval, d.time + dtRemaining),
    }));

  const priceAt = (s: number, dtRemaining: number, r: number, v: number): number => {
    const tEval = timeToExpiry + dtRemaining;
    return priceAmericanCrrDiscrete({
      spot: s,
      strike,
      timeToExpiry: tEval,
      rate: r,
      dividendYield,
      volatility: v,
      contractType,
      discreteDividends: dtRemaining === 0 ? activeDividends : shiftDividends(dtRemaining, tEval),
      steps,
    });
  };

  const price = priceAt(spot, 0, rate, volatility);
  const vUpS = priceAt(spot + dS, 0, rate, volatility);
  const vDnS = priceAt(spot - dS, 0, rate, volatility);
  const delta = (vUpS - vDnS) / (2 * dS);
  const gamma = (vUpS - 2 * price + vDnS) / (dS * dS);

  const vUpT = priceAt(spot, dT, rate, volatility);
  const theta = useBackwardTimeStep
    ? (price - vUpT) / dT
    : (priceAt(spot, -dT, rate, volatility) - vUpT) / (2 * dT);
  const thetaDaily = theta / 365;

  const vUpV = priceAt(spot, 0, rate, volatility + dSig);
  const vDnV = priceAt(spot, 0, rate, volatility - dSig);
  const vega = (vUpV - vDnV) / (2 * dSig);
  const vegaPer1Pct = vega / 100;

  const vUpR = priceAt(spot, 0, rate + dR, volatility);
  const vDnR = priceAt(spot, 0, rate - dR, volatility);
  const rho = (vUpR - vDnR) / (2 * dR);

  const vUpSUpV = priceAt(spot + dS, 0, rate, volatility + dSig);
  const vUpSDnV = priceAt(spot + dS, 0, rate, volatility - dSig);
  const vDnSUpV = priceAt(spot - dS, 0, rate, volatility + dSig);
  const vDnSDnV = priceAt(spot - dS, 0, rate, volatility - dSig);
  const vanna = (vUpSUpV - vUpSDnV - vDnSUpV + vDnSDnV) / (4 * dS * dSig);

  const deltaUpT =
    (priceAt(spot + dS, dT, rate, volatility) -
      priceAt(spot - dS, dT, rate, volatility)) /
    (2 * dS);
  const charm = useBackwardTimeStep
    ? (delta - deltaUpT) / dT
    : ((priceAt(spot + dS, -dT, rate, volatility) -
        priceAt(spot - dS, -dT, rate, volatility)) /
        (2 * dS) -
        deltaUpT) /
      (2 * dT);

  if (
    !Number.isFinite(price) ||
    !Number.isFinite(delta) ||
    !Number.isFinite(gamma) ||
    !Number.isFinite(theta) ||
    !Number.isFinite(thetaDaily) ||
    !Number.isFinite(vega) ||
    !Number.isFinite(vegaPer1Pct) ||
    !Number.isFinite(rho) ||
    !Number.isFinite(vanna) ||
    !Number.isFinite(charm)
  ) {
    return null;
  }

  const vomma = (vUpV - 2 * price + vDnV) / (dSig * dSig);
  const vUp2S = priceAt(spot + 2 * dS, 0, rate, volatility);
  const vDn2S = priceAt(spot - 2 * dS, 0, rate, volatility);
  const speed = (vUp2S - 2 * vUpS + 2 * vDnS - vDn2S) / (2 * dS * dS * dS);
  const gammaUpV = (vUpSUpV - 2 * vUpV + vDnSUpV) / (dS * dS);
  const gammaDnV = (vUpSDnV - 2 * vDnV + vDnSDnV) / (dS * dS);
  const zomma = (gammaUpV - gammaDnV) / (2 * dSig);
  const gammaUpT =
    (priceAt(spot + dS, dT, rate, volatility) -
      2 * vUpT +
      priceAt(spot - dS, dT, rate, volatility)) /
    (dS * dS);
  const color = useBackwardTimeStep
    ? (gamma - gammaUpT) / dT
    : ((priceAt(spot + dS, -dT, rate, volatility) -
        2 * priceAt(spot, -dT, rate, volatility) +
        priceAt(spot - dS, -dT, rate, volatility)) /
        (dS * dS) -
        gammaUpT) /
      (2 * dT);

  return {
    price,
    delta,
    gamma,
    theta,
    thetaDaily,
    vega,
    vegaPer1Pct,
    rho,
    vanna,
    charm,
    vomma,
    speed,
    zomma,
    color,
  };
}

function unavailableBreakdown(
  pos: PortfolioPositionGreeksInput,
): PortfolioPositionGreeksBreakdown {
  return {
    id: pos.id,
    assetClass: pos.assetClass,
    symbol: pos.symbol,
    underlying: pos.underlying,
    signedQty: pos.signedQty,
    multiplier: pos.multiplier,
    status: 'UNAVAILABLE',
    model: 'UNAVAILABLE',
    deltaShares: Number.NaN,
    spyBetaWeightedDelta: Number.NaN,
    gammaDollarsPer1Pct: Number.NaN,
    thetaDollarsPerDay: Number.NaN,
    vegaDollarsPer1VolPt: Number.NaN,
    vannaDollarsPer1VolPt: Number.NaN,
    charmDollarsPerDay: Number.NaN,
    unitGreeks: null,
  };
}

function computePositionGreeks(
  pos: PortfolioPositionGreeksInput,
  spySpot: number | null | undefined,
): PortfolioPositionGreeksBreakdown {
  if (
    !Number.isFinite(pos.signedQty) ||
    !isPosFinite(pos.multiplier) ||
    !isPosFinite(pos.spot)
  ) {
    return unavailableBreakdown(pos);
  }

  const spySpotValid = isPosFinite(spySpot);
  const betaValid = isFiniteNum(pos.betaToSpy);

  if (pos.assetClass === 'US_EQUITY') {
    const deltaShares = pos.signedQty * pos.multiplier;
    const spyBetaWeightedDelta =
      spySpotValid && betaValid
        ? (pos.spot / spySpot) * pos.betaToSpy * deltaShares
        : Number.NaN;
    return {
      id: pos.id,
      assetClass: 'US_EQUITY',
      symbol: pos.symbol,
      underlying: pos.underlying,
      signedQty: pos.signedQty,
      multiplier: pos.multiplier,
      status: 'OK',
      model: 'EQUITY_SPOT',
      deltaShares,
      spyBetaWeightedDelta,
      gammaDollarsPer1Pct: 0,
      thetaDollarsPerDay: 0,
      vegaDollarsPer1VolPt: 0,
      vannaDollarsPer1VolPt: 0,
      charmDollarsPerDay: 0,
      unitGreeks: null,
    };
  }

  const timeToExp = pos.timeToExpiryYears;
  if (
    !isPosFinite(pos.strike) ||
    !isPosFinite(timeToExp) ||
    !isPosFinite(pos.iv) ||
    !isFiniteNum(pos.rate) ||
    !isFiniteNum(pos.dividendYield) ||
    pos.dividendYield < 0 ||
    (pos.optionType !== 'call' && pos.optionType !== 'put')
  ) {
    return unavailableBreakdown(pos);
  }

  const discreteDivs = pos.discreteDividends ?? [];
  for (const div of discreteDivs) {
    if (!Number.isFinite(div.time) || !Number.isFinite(div.amount) || div.time <= 0 || div.amount < 0) {
      return unavailableBreakdown(pos);
    }
  }
  const activeDividends = discreteDivs.filter(
    (d) => d.amount > 0 && d.time > 0 && d.time <= timeToExp,
  );

  const exerciseStyle = pos.exerciseStyle ?? 'AMERICAN';
  let unitGreeks: OptionGreeksResult | null = null;
  let model: PortfolioPositionGreeksBreakdown['model'] = 'UNAVAILABLE';

  if (exerciseStyle === 'EUROPEAN') {
    unitGreeks = greeksBsm({
      spot: pos.spot,
      strike: pos.strike,
      timeToExpiry: timeToExp,
      rate: pos.rate,
      dividendYield: pos.dividendYield,
      volatility: pos.iv,
      contractType: pos.optionType,
    });
    model = 'BSM_EUROPEAN';
  } else if (activeDividends.length > 0) {
    const steps = pos.crrSteps ?? DEFAULT_CRR_STEPS;
    unitGreeks = evaluateCrrDiscreteFdGreeks(
      pos.spot,
      pos.strike,
      timeToExp,
      pos.rate,
      pos.dividendYield,
      pos.iv,
      pos.optionType,
      activeDividends,
      steps,
    );
    model = 'AMERICAN_CRR_DISCRETE_FD';
  } else {
    unitGreeks = greeksAmericanFiniteDiffOrAnalytical({
      spot: pos.spot,
      strike: pos.strike,
      timeToExpiry: timeToExp,
      rate: pos.rate,
      dividendYield: pos.dividendYield,
      volatility: pos.iv,
      contractType: pos.optionType,
    });
    model = 'AMERICAN_BS2002_FD';
  }

  if (
    unitGreeks === null ||
    !Number.isFinite(unitGreeks.delta) ||
    !Number.isFinite(unitGreeks.gamma) ||
    !Number.isFinite(unitGreeks.thetaDaily) ||
    !Number.isFinite(unitGreeks.vegaPer1Pct) ||
    !Number.isFinite(unitGreeks.vanna) ||
    !Number.isFinite(unitGreeks.charm)
  ) {
    return unavailableBreakdown(pos);
  }

  const scale = pos.signedQty * pos.multiplier;
  const deltaShares = scale * unitGreeks.delta;
  const spyBetaWeightedDelta =
    spySpotValid && betaValid
      ? (pos.spot / spySpot) * pos.betaToSpy * deltaShares
      : Number.NaN;
  const gammaDollarsPer1Pct = scale * unitGreeks.gamma * pos.spot * pos.spot * 0.01;
  const thetaDollarsPerDay = scale * unitGreeks.thetaDaily;
  const vegaDollarsPer1VolPt = scale * unitGreeks.vegaPer1Pct;
  const vannaDollarsPer1VolPt = scale * unitGreeks.vanna * pos.spot * 0.01;
  const charmDollarsPerDay = scale * (unitGreeks.charm / 365) * pos.spot;

  return {
    id: pos.id,
    assetClass: 'US_OPTION',
    symbol: pos.symbol,
    underlying: pos.underlying,
    signedQty: pos.signedQty,
    multiplier: pos.multiplier,
    status: 'OK',
    model,
    deltaShares,
    spyBetaWeightedDelta,
    gammaDollarsPer1Pct,
    thetaDollarsPerDay,
    vegaDollarsPer1VolPt,
    vannaDollarsPer1VolPt,
    charmDollarsPerDay,
    unitGreeks,
  };
}

/**
 * Pure portfolio Greeks aggregator across options (European BSM, American BS2002 FD,
 * and CRR discrete-dividend FD) and spot equities. Zero fallback on missing IV/spot/beta.
 */
export function computePortfolioGreeks(input: ComputePortfolioGreeksInput): PortfolioGreeksSummary {
  const positions = input.positions.map((pos) => computePositionGreeks(pos, input.spySpot));
  const totalLegs = positions.length;

  let coveredLegs = 0;
  let hasUnavailableGreek = false;
  let hasMissingBeta = false;

  let netDeltaShares = 0;
  let spyBetaWeightedDelta = 0;
  let netGammaDollarsPer1Pct = 0;
  let netThetaDollarsPerDay = 0;
  let netVegaDollarsPer1VolPt = 0;
  let netVannaDollarsPer1VolPt = 0;
  let netCharmDollarsPerDay = 0;

  for (const pos of positions) {
    if (pos.status !== 'OK') {
      hasUnavailableGreek = true;
      continue;
    }
    coveredLegs += 1;
    netDeltaShares += pos.deltaShares;
    netGammaDollarsPer1Pct += pos.gammaDollarsPer1Pct;
    netThetaDollarsPerDay += pos.thetaDollarsPerDay;
    netVegaDollarsPer1VolPt += pos.vegaDollarsPer1VolPt;
    netVannaDollarsPer1VolPt += pos.vannaDollarsPer1VolPt;
    netCharmDollarsPerDay += pos.charmDollarsPerDay;

    if (!Number.isFinite(pos.spyBetaWeightedDelta)) {
      hasMissingBeta = true;
    } else {
      spyBetaWeightedDelta += pos.spyBetaWeightedDelta;
    }
  }

  return {
    netDeltaShares: hasUnavailableGreek ? Number.NaN : netDeltaShares,
    spyBetaWeightedDelta: hasUnavailableGreek || hasMissingBeta ? Number.NaN : spyBetaWeightedDelta,
    netGammaDollarsPer1Pct: hasUnavailableGreek ? Number.NaN : netGammaDollarsPer1Pct,
    netThetaDollarsPerDay: hasUnavailableGreek ? Number.NaN : netThetaDollarsPerDay,
    netVegaDollarsPer1VolPt: hasUnavailableGreek ? Number.NaN : netVegaDollarsPer1VolPt,
    netVannaDollarsPer1VolPt: hasUnavailableGreek ? Number.NaN : netVannaDollarsPer1VolPt,
    netCharmDollarsPerDay: hasUnavailableGreek ? Number.NaN : netCharmDollarsPerDay,
    coveredLegs,
    totalLegs,
    units: PORTFOLIO_GREEKS_UNITS,
    positions,
  };
}
