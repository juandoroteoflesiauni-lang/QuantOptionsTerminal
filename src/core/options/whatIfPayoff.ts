/**
 * Simulador puro de Payoff "What-If" (`ΔIV` y `T+n`) para estructuras multipata (Pieza 46).
 *
 * Garantías de diseño (`AGENTS.md` / `SPEC.md`):
 *  - Funciones 100 % puras: cero red, cero E/S, cero UI y cero mutación de argumentos.
 *  - Reutiliza los núcleos americanos y BSM (`greeksBsm`, `evaluateOptionAtExpiry`,
 *    `SECONDS_PER_YEAR_365`) sin duplicar fórmulas.
 *  - Degradación honesta: ante inputs inválidos o no finitos devuelve `NaN` sin
 *    fabricar valores de respaldo; si un desplazamiento negativo de IV lleva una pata
 *    por debajo de `minVolatility` físico (`> 0`), aplica ese piso explícito y reporta
 *    `ivClampedLegs > 0` para transparencia en UI.
 */

import {
  evaluateOptionAtExpiry,
  greeksBsm,
  SECONDS_PER_YEAR_365,
} from './blackScholes.js';
import { greeksAmericanFiniteDiffOrAnalytical, priceAmericanBjerksund2002,
  priceAmericanCrrDiscrete, type DiscreteCashDividend } from './american.js';
import type { BsmInput, OptionContractType } from './types.js';

const SECONDS_PER_DAY = 86_400;
export const DEFAULT_WHAT_IF_MIN_IV = 0.005;
export const DEFAULT_US_OPTION_MULTIPLIER = 100;
export const WHAT_IF_HEATMAP_SIGMA_STEPS = [-2, -1.33, -0.67, 0, 0.67, 1.33, 2] as const;
export const WHAT_IF_HEATMAP_IV_SHIFT_STEPS = [-15, -10, -5, 0, 5, 10, 15] as const;

interface PricingMode {
  readonly model?: 'american' | 'european';
  readonly stickyMode?: 'STICKY_STRIKE' | 'STICKY_DELTA';
  /** Pure reference smile indexed by signed BSM spot delta, before the parallel shift. */
  readonly smileIv?: ((delta: number, leg: WhatIfOptionLeg) => number) | undefined;
}

export interface WhatIfOptionLeg {
  readonly rate?: number;
  readonly discreteDividends?: readonly DiscreteCashDividend[];
  readonly steps?: number;
  readonly id?: string;
  readonly label?: string;
  readonly contractType: OptionContractType;
  readonly strike: number;
  /** Posición firmada en unidades de estructura (+1 compra, -1 venta, -2 cuerpo, etc.). */
  readonly quantity: number;
  /** Volatilidad implícita base decimal (p. ej. `0.25` para 25 %). */
  readonly iv: number;
  /** Tiempo inicial al vencimiento en años (ACT/365) en `T+0`. */
  readonly timeToExpiry: number;
  /** Prima por acción de entrada en `T+0` (+ compra / mark de entrada). */
  readonly entryPrice: number;
}

export interface WhatIfGreeksSummary {
  /** Por 1 unidad de estructura (por acción). */
  readonly deltaPerUnit: number;
  readonly gammaPerUnit: number;
  readonly thetaDailyPerUnit: number;
  readonly vegaPer1PctPerUnit: number;
  /** Escalado por `contracts * contractMultiplier` (p. ej. `100` acciones US). */
  readonly deltaShares: number;
  readonly gammaShares: number;
  readonly thetaDailyUsd: number;
  readonly vegaPer1PctUsd: number;
}

export interface WhatIfEvaluationInput extends PricingMode {
  readonly spot: number;
  readonly legs: readonly WhatIfOptionLeg[];
  readonly rate: number;
  readonly dividendYield: number;
  /** Desplazamiento paralelo de IV en puntos porcentuales (`-30` a `+30`). */
  readonly ivShiftPts: number;
  /** Días calendario transcurridos desde `T+0` (`0` a `horizonDte`). */
  readonly elapsedDays: number;
  /** Días al horizonte de vencimiento de la estructura (p. ej. DTE de la pata corta). */
  readonly horizonDte: number;
  readonly contracts?: number;
  readonly contractMultiplier?: number;
  readonly minVolatility?: number;
  readonly secondsPerYear?: number;
}

export interface WhatIfPointResult {
  readonly spot: number;
  readonly pnlT0: number;
  readonly pnlTn: number;
  readonly pnlExpiry: number;
  readonly pnlTnZeroIvShift: number;
  /** Atribución exacta de P&L por cambio de IV en `(spot, T+n)`: `pnlTn - pnlTnZeroIvShift`. */
  readonly ivShockPnlAttribution: number;
  /** Atribución por paso de tiempo a spot e IV base fijos: `pnlTnZeroIvShift - pnlT0ZeroIvShift`. */
  readonly timeDecayPnlAttribution: number;
  readonly valuePerUnitT0: number;
  readonly valuePerUnitTn: number;
  readonly valuePerUnitExpiry: number;
  readonly netEntryDebitPerUnit: number;
  readonly greeksTn: WhatIfGreeksSummary;
  readonly greeksT0: WhatIfGreeksSummary;
  readonly ivClampedLegs: number;
}

export interface WhatIfSurfaceInput extends PricingMode {
  readonly referenceSpot: number;
  readonly legs: readonly WhatIfOptionLeg[];
  readonly rate: number;
  readonly dividendYield: number;
  readonly ivShiftPts: number;
  readonly elapsedDays: number;
  readonly horizonDte: number;
  readonly contracts?: number;
  readonly contractMultiplier?: number;
  readonly minVolatility?: number;
  readonly secondsPerYear?: number;
  /** Factor porcentual inferior/superior respecto a strikes/spot (por defecto 0.22 = +-22 %). */
  readonly spotRangePct?: number;
  readonly gridSteps?: number;
  /** Niveles opcionales extra de spot para incluir exactamente (breakevens, strikes, walls). */
  readonly extraSpots?: readonly number[];
}

export interface WhatIfCurvePoint {
  readonly spot: number;
  readonly pnlT0: number;
  readonly pnlTn: number;
  readonly pnlExpiry: number;
}

export interface WhatIfSurfaceResult {
  readonly minSpot: number;
  readonly maxSpot: number;
  readonly horizonDte: number;
  readonly elapsedDays: number;
  readonly ivShiftPts: number;
  readonly positionScale: number;
  readonly netEntryDebitPerUnit: number;
  readonly netEntryDebitUsd: number;
  readonly maxGainExpiry: number;
  readonly unlimitedLossExpiry: boolean | null;
  readonly maxLossExpiry: number;
  readonly maxGainTn: number;
  readonly maxLossTn: number;
  readonly atSpot: WhatIfPointResult;
  readonly curve: readonly WhatIfCurvePoint[];
}

interface LegEvalOutput {
  readonly vomma: number;
  readonly vanna: number;
  readonly charm: number;
  readonly price: number;
  readonly delta: number;
  readonly gamma: number;
  readonly thetaDaily: number;
  readonly vegaPer1Pct: number;
  readonly ivClamped: boolean;
}

interface PortfolioSnapshot {
  readonly vomma: number;
  readonly vanna: number;
  readonly charm: number;
  readonly valuePerUnit: number;
  readonly pnlUsd: number;
  readonly deltaPerUnit: number;
  readonly gammaPerUnit: number;
  readonly thetaDailyPerUnit: number;
  readonly vegaPer1PctPerUnit: number;
  readonly ivClampedLegs: number;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function buildNanGreeksSummary(): WhatIfGreeksSummary {
  return {
    deltaPerUnit: Number.NaN,
    gammaPerUnit: Number.NaN,
    thetaDailyPerUnit: Number.NaN,
    vegaPer1PctPerUnit: Number.NaN,
    deltaShares: Number.NaN,
    gammaShares: Number.NaN,
    thetaDailyUsd: Number.NaN,
    vegaPer1PctUsd: Number.NaN,
  };
}

// The CRR clock advances with the valuation date, including the ex-dividend schedule.
function americanKernel(b: BsmInput, leg: WhatIfOptionLeg, priceOnly: boolean) {
  const schedule = leg.discreteDividends;
  const lattice = !!schedule?.length || leg.steps !== undefined;
  const noEarlyExercise = b.contractType === 'call'
    ? b.rate >= 0 && b.dividendYield <= 0 : b.rate <= 0 && b.dividendYield >= 0;
  if (!lattice && noEarlyExercise) return greeksBsm(b);
  const price = (spot: number, volatility: number, timeToExpiry: number) => {
    const params = { ...b, spot, volatility, timeToExpiry };
    if (!lattice) return priceAmericanBjerksund2002(params);
    const elapsed = leg.timeToExpiry - timeToExpiry;
    const discreteDividends = (schedule ?? []).filter(d => d.time - elapsed > 1e-14)
      .map(d => ({ time: d.time-elapsed, amount: d.amount }));
    return priceAmericanCrrDiscrete({ ...params, discreteDividends,
      ...(leg.steps !== undefined ? { steps: leg.steps } : {}) });
  };
  const { spot: s, timeToExpiry: t, volatility: v } = b;
  // Curve and matrix nodes need only the price, never the finite difference stencil.
  if (priceOnly) return { price: price(s,v,t), delta: NaN, gamma: NaN, thetaDaily: NaN,
    vegaPer1Pct: NaN, vomma: NaN, vanna: NaN, charm: NaN };
  const ds = s*1e-3, dv = v*1e-3, dt = Math.min(t/2, 1/3650);
  const mid = price(s,v,t), up = price(s,v+dv,t), down = price(s,v-dv,t);
  const vomma = (up+down-2*mid)/(dv*dv);
  if (!lattice) return { ...greeksAmericanFiniteDiffOrAnalytical(b), vomma };
  const delta = (vol: number, time: number) => (price(s+ds,vol,time)-price(s-ds,vol,time))/(2*ds);
  return {
    price: mid, delta: delta(v,t), gamma: (price(s+ds,v,t)+price(s-ds,v,t)-2*mid)/(ds*ds),
    thetaDaily: (price(s,v,t-dt)-price(s,v,t+dt))/(730*dt),
    vegaPer1Pct: (up-down)/(200*dv), vomma,
    vanna: (delta(v+dv,t)-delta(v-dv,t))/(2*dv),
    charm: (delta(v,t-dt)-delta(v,t+dt))/(2*dt),
  };
}

function evaluateSingleLeg(
  spot: number,
  leg: WhatIfOptionLeg,
  rate: number,
  dividendYield: number,
  remainingTimeYears: number,
  ivShiftDecimal: number,
  minVolatility: number,
  mode: PricingMode,
  priceOnly = false,
): LegEvalOutput | null {
  if (
    !isPositiveFinite(spot)
    || !isPositiveFinite(leg.strike)
    || !Number.isFinite(leg.quantity)
    || leg.quantity === 0
    || !isPositiveFinite(leg.iv)
    || (mode.model === 'american' && leg.discreteDividends?.some(d =>
      !isPositiveFinite(d.time) || d.time > leg.timeToExpiry || !Number.isFinite(d.amount) || d.amount < 0))
    || !Number.isFinite(leg.timeToExpiry)
    || leg.timeToExpiry < 0
    || !Number.isFinite(leg.entryPrice)
    || !Number.isFinite(rate)
    || !Number.isFinite(dividendYield)
    || !Number.isFinite(remainingTimeYears)
  ) {
    return null;
  }

  // En vencimiento de la pata (`T <= 0`): valor intrinseco exacto y griegas terminales.
  if (remainingTimeYears <= 1e-12) {
    const intrinsic = evaluateOptionAtExpiry(spot, leg.strike, leg.contractType);
    if (!Number.isFinite(intrinsic)) {
      return null;
    }
    let terminalDelta = 0;
    if (leg.contractType === 'call') {
      terminalDelta = spot > leg.strike ? 1 : spot < leg.strike ? 0 : 0.5;
    } else {
      terminalDelta = spot < leg.strike ? -1 : spot > leg.strike ? 0 : -0.5;
    }
    return {
      price: intrinsic, vomma: 0, vanna: 0, charm: 0,
      delta: terminalDelta,
      gamma: 0,
      thetaDaily: 0,
      vegaPer1Pct: 0,
      ivClamped: false,
    };
  }

  const params = { spot, strike: leg.strike, timeToExpiry: remainingTimeYears, rate,
    dividendYield, contractType: leg.contractType };
  let shifted = leg.iv + ivShiftDecimal;
  if (mode.stickyMode === 'STICKY_DELTA') {
    if (!mode.smileIv) return null;
    for (let i = 0; ; i++) {
      const delta = greeksBsm({ ...params, volatility: Math.max(minVolatility, shifted) }).delta;
      if (!Number.isFinite(delta) || i >= 100) return null;
      const iv = mode.smileIv(delta, leg);
      if (!isPositiveFinite(iv)) return null;
      const next = iv+ivShiftDecimal;
      if (Math.abs(next-shifted) <= 1e-14) { shifted = next; break; }
      shifted = (shifted+next)/2;
    }
  }
  const ivClamped = shifted < minVolatility;
  const effectiveIv = ivClamped ? minVolatility : shifted;
  const bsm = { ...params, volatility: effectiveIv };
  const res = mode.model === 'american' ? americanKernel(bsm,leg,priceOnly) : greeksBsm(bsm);
  const sd = effectiveIv*Math.sqrt(remainingTimeYears);
  const d1 = (Math.log(spot/leg.strike)+(rate-dividendYield)*remainingTimeYears)/sd+sd/2;
  const vomma = 'vomma' in res && typeof res.vomma === 'number'
    ? res.vomma : res.vegaPer1Pct*100*d1*(d1-sd)/effectiveIv;

  if (
    !Number.isFinite(res.price)
    || (!priceOnly && (!Number.isFinite(res.delta)
    || !Number.isFinite(res.gamma)
    || !Number.isFinite(res.thetaDaily)
    || !Number.isFinite(res.vegaPer1Pct)))
  ) {
    return null;
  }

  return {
    price: res.price, vomma, vanna: res.vanna, charm: res.charm,
    delta: res.delta,
    gamma: res.gamma,
    thetaDaily: res.thetaDaily,
    vegaPer1Pct: res.vegaPer1Pct,
    ivClamped,
  };
}

function evaluatePortfolioAtState(
  spot: number,
  legs: readonly WhatIfOptionLeg[],
  rate: number,
  dividendYield: number,
  elapsedYears: number,
  ivShiftDecimal: number,
  netEntryDebitPerUnit: number,
  positionScale: number,
  minVolatility: number,
  mode: PricingMode,
  priceOnly = false,
): PortfolioSnapshot | null {
  if (legs.length === 0 || !Number.isFinite(netEntryDebitPerUnit)) {
    return null;
  }

  let vomma = 0, vanna = 0, charm = 0;
  let valuePerUnit = 0;
  let deltaPerUnit = 0;
  let gammaPerUnit = 0;
  let thetaDailyPerUnit = 0;
  let vegaPer1PctPerUnit = 0;
  let ivClampedLegs = 0;

  for (const leg of legs) {
    const remainingTime = Math.max(0, leg.timeToExpiry - elapsedYears);
    const out = evaluateSingleLeg(
      spot,
      leg,
      leg.rate ?? rate,
      dividendYield,
      remainingTime,
      ivShiftDecimal,
      minVolatility,
      mode,
      priceOnly,
    );
    if (out === null) {
      return null;
    }
    vomma += leg.quantity*out.vomma;
    vanna += leg.quantity*out.vanna;
    charm += leg.quantity*out.charm;
    valuePerUnit += leg.quantity * out.price;
    deltaPerUnit += leg.quantity * out.delta;
    gammaPerUnit += leg.quantity * out.gamma;
    thetaDailyPerUnit += leg.quantity * out.thetaDaily;
    vegaPer1PctPerUnit += leg.quantity * out.vegaPer1Pct;
    if (out.ivClamped) {
      ivClampedLegs += 1;
    }
  }

  const pnlUsd = (valuePerUnit - netEntryDebitPerUnit) * positionScale;
  return {
    valuePerUnit, vomma, vanna, charm,
    pnlUsd,
    deltaPerUnit,
    gammaPerUnit,
    thetaDailyPerUnit,
    vegaPer1PctPerUnit,
    ivClampedLegs,
  };
}

function toGreeksSummary(
  snapshot: PortfolioSnapshot | null,
  positionScale: number,
): WhatIfGreeksSummary {
  if (snapshot === null) {
    return buildNanGreeksSummary();
  }
  return {
    deltaPerUnit: snapshot.deltaPerUnit,
    gammaPerUnit: snapshot.gammaPerUnit,
    thetaDailyPerUnit: snapshot.thetaDailyPerUnit,
    vegaPer1PctPerUnit: snapshot.vegaPer1PctPerUnit,
    deltaShares: snapshot.deltaPerUnit * positionScale,
    gammaShares: snapshot.gammaPerUnit * positionScale,
    thetaDailyUsd: snapshot.thetaDailyPerUnit * positionScale,
    vegaPer1PctUsd: snapshot.vegaPer1PctPerUnit * positionScale,
  };
}

// Calendar DTE is an integer day label. Anchor it to the nearest expiry
// within that day, retaining the exact separation between calendar legs.
function expiryClock(input: WhatIfEvaluationInput | WhatIfSurfaceInput, secondsPerYear: number) {
  const day = SECONDS_PER_DAY / secondsPerYear;
  const horizon = input.horizonDte * day;
  let distance = day;
  let expiry = horizon;
  for (const leg of input.legs) {
    const diff = Math.abs(leg.timeToExpiry - horizon);
    if (diff < distance || (diff === distance && leg.timeToExpiry < expiry)) {
      expiry = leg.timeToExpiry;
      distance = diff;
    }
  }
  return expiry;
}

function computeNetEntryDebitPerUnit(legs: readonly WhatIfOptionLeg[]): number {
  if (legs.length === 0) return Number.NaN;
  let total = 0;
  for (const leg of legs) {
    if (!Number.isFinite(leg.quantity) || leg.quantity === 0 || !Number.isFinite(leg.entryPrice)) {
      return Number.NaN;
    }
    total += leg.quantity * leg.entryPrice;
  }
  return total;
}

/**
 * Evalúa un punto de spot concreto devolviendo las 3 curvas simultáneas
 * (`T+0`, `T+n` con `ΔIV`, `Vencimiento`), griegas proyectadas y atribución
 * exacta de ganancia/pérdida por shock de volatilidad (`ivShockPnlAttribution`).
 */
export function evaluateWhatIfPoint(input: WhatIfEvaluationInput): WhatIfPointResult {
  return evaluatePoint(input, false);
}

function evaluatePoint(input: WhatIfEvaluationInput, priceOnly: boolean): WhatIfPointResult {
  const contracts = input.contracts ?? 1;
  const contractMultiplier = input.contractMultiplier ?? DEFAULT_US_OPTION_MULTIPLIER;
  const minVolatility = input.minVolatility ?? DEFAULT_WHAT_IF_MIN_IV;
  const secondsPerYear = input.secondsPerYear ?? SECONDS_PER_YEAR_365;
  const positionScale = contracts * contractMultiplier;
  const netEntryDebitPerUnit = computeNetEntryDebitPerUnit(input.legs);

  const invalid =
    !isPositiveFinite(input.spot)
    || !isPositiveFinite(contracts)
    || !isPositiveFinite(contractMultiplier)
    || !isPositiveFinite(minVolatility)
    || !isPositiveFinite(secondsPerYear)
    || !Number.isFinite(input.ivShiftPts)
    || !Number.isFinite(input.elapsedDays)
    || !Number.isFinite(input.horizonDte)
    || input.horizonDte < 0
    || !Number.isFinite(netEntryDebitPerUnit);

  if (invalid) {
    return {
      spot: input.spot,
      pnlT0: Number.NaN,
      pnlTn: Number.NaN,
      pnlExpiry: Number.NaN,
      pnlTnZeroIvShift: Number.NaN,
      ivShockPnlAttribution: Number.NaN,
      timeDecayPnlAttribution: Number.NaN,
      valuePerUnitT0: Number.NaN,
      valuePerUnitTn: Number.NaN,
      valuePerUnitExpiry: Number.NaN,
      netEntryDebitPerUnit,
      greeksTn: buildNanGreeksSummary(),
      greeksT0: buildNanGreeksSummary(),
      ivClampedLegs: 0,
    };
  }

  const clampedElapsedDays = Math.min(Math.max(input.elapsedDays, 0), input.horizonDte);
  const elapsedYearsTn = (clampedElapsedDays * SECONDS_PER_DAY) / secondsPerYear;
  const ivShiftDecimal = input.ivShiftPts / 100;

  const snapT0Zero = evaluatePortfolioAtState(
    input.spot,
    input.legs,
    input.rate,
    input.dividendYield,
    0,
    0,
    netEntryDebitPerUnit,
    positionScale,
    minVolatility,
    input, priceOnly,
  );
  const snapTnZero = elapsedYearsTn === 0 ? snapT0Zero : evaluatePortfolioAtState(
    input.spot,
    input.legs,
    input.rate,
    input.dividendYield,
    elapsedYearsTn,
    0,
    netEntryDebitPerUnit,
    positionScale,
    minVolatility,
    input, priceOnly || ivShiftDecimal !== 0,
  );
  const snapTnShifted = ivShiftDecimal === 0 ? snapTnZero : evaluatePortfolioAtState(
    input.spot,
    input.legs,
    input.rate,
    input.dividendYield,
    elapsedYearsTn,
    ivShiftDecimal,
    netEntryDebitPerUnit,
    positionScale,
    minVolatility,
    input, priceOnly,
  );
  const snapExpiry = evaluatePortfolioAtState(
    input.spot,
    input.legs,
    input.rate,
    input.dividendYield,
    expiryClock(input, secondsPerYear),
    ivShiftDecimal,
    netEntryDebitPerUnit,
    positionScale,
    minVolatility,
    input, true,
  );

  // A missing delta outside the observed smile invalidates that state alone.
  const pnlT0 = snapT0Zero?.pnlUsd ?? Number.NaN;
  const pnlTn = snapTnShifted?.pnlUsd ?? Number.NaN;
  const pnlTnZeroIvShift = snapTnZero?.pnlUsd ?? Number.NaN;
  return {
    spot: input.spot,
    pnlT0, pnlTn, pnlTnZeroIvShift,
    pnlExpiry: snapExpiry?.pnlUsd ?? Number.NaN,
    ivShockPnlAttribution: pnlTn - pnlTnZeroIvShift,
    timeDecayPnlAttribution: pnlTnZeroIvShift - pnlT0,
    valuePerUnitT0: snapT0Zero?.valuePerUnit ?? Number.NaN,
    valuePerUnitTn: snapTnShifted?.valuePerUnit ?? Number.NaN,
    valuePerUnitExpiry: snapExpiry?.valuePerUnit ?? Number.NaN,
    netEntryDebitPerUnit,
    greeksTn: snapTnShifted ? toGreeksSummary(snapTnShifted, positionScale) : buildNanGreeksSummary(),
    greeksT0: snapT0Zero ? toGreeksSummary(snapT0Zero, positionScale) : buildNanGreeksSummary(),
    ivClampedLegs: snapTnShifted?.ivClampedLegs ?? Number.NaN,
  };
}

/**
 * Genera la malla completa de spot con las 3 curvas simultáneas (`T+0`, `T+n` ΔIV y
 * `Vencimiento`) para el Simulador Payoff What-If en el Inspector Activo.
 */
export function simulateWhatIfPayoffSurface(input: WhatIfSurfaceInput): WhatIfSurfaceResult {
  const contracts = input.contracts ?? 1;
  const contractMultiplier = input.contractMultiplier ?? DEFAULT_US_OPTION_MULTIPLIER;
  const minVolatility = input.minVolatility ?? DEFAULT_WHAT_IF_MIN_IV;
  const secondsPerYear = input.secondsPerYear ?? SECONDS_PER_YEAR_365;
  const spotRangePct = input.spotRangePct ?? 0.22;
  const gridSteps = Math.max(21, Math.min(241, Math.round(input.gridSteps ?? 81)));
  const positionScale = contracts * contractMultiplier;

  const atSpot = evaluateWhatIfPoint({
    ...input,
    spot: input.referenceSpot,
    legs: input.legs,
    rate: input.rate,
    dividendYield: input.dividendYield,
    ivShiftPts: input.ivShiftPts,
    elapsedDays: input.elapsedDays,
    horizonDte: input.horizonDte,
    contracts,
    contractMultiplier,
    minVolatility,
    secondsPerYear,
  });

  if (
    !isPositiveFinite(input.referenceSpot)
    || !isPositiveFinite(spotRangePct)
    || !Number.isFinite(atSpot.pnlT0)
    || input.legs.length === 0
  ) {
    return {
      minSpot: Number.NaN,
      maxSpot: Number.NaN,
      horizonDte: input.horizonDte,
      elapsedDays: input.elapsedDays,
      ivShiftPts: input.ivShiftPts,
      positionScale,
      netEntryDebitPerUnit: atSpot.netEntryDebitPerUnit,
      netEntryDebitUsd: Number.NaN,
      maxGainExpiry: Number.NaN,
      unlimitedLossExpiry: null,
      maxLossExpiry: Number.NaN,
      maxGainTn: Number.NaN,
      maxLossTn: Number.NaN,
      atSpot,
      curve: [],
    };
  }

  const validStrikes = input.legs
    .map((leg) => leg.strike)
    .filter((k) => isPositiveFinite(k));
  const minStrike = validStrikes.length > 0 ? Math.min(...validStrikes) : input.referenceSpot;
  const maxStrike = validStrikes.length > 0 ? Math.max(...validStrikes) : input.referenceSpot;
  const lowAnchor = Math.min(input.referenceSpot, minStrike);
  const highAnchor = Math.max(input.referenceSpot, maxStrike);
  const minSpot = Math.max(0.01, lowAnchor * (1 - spotRangePct));
  const maxSpot = highAnchor * (1 + spotRangePct);

  const spotValues = new Set<number>();
  for (let i = 0; i < gridSteps; i += 1) {
    const s = minSpot + ((maxSpot - minSpot) * i) / (gridSteps - 1);
    spotValues.add(Number(s.toFixed(6)));
  }
  spotValues.add(input.referenceSpot);
  for (const k of validStrikes) {
    if (k >= minSpot && k <= maxSpot) {
      spotValues.add(k);
    }
  }
  for (const s of input.extraSpots ?? []) {
    if (isPositiveFinite(s) && s >= minSpot && s <= maxSpot) {
      spotValues.add(s);
    }
  }

  // Surviving calendar calls retain their carry in the high-spot limit.
  const expiry = expiryClock(input, secondsPerYear);
  const callSlope = input.legs.reduce((sum, leg) => {
    if (leg.contractType !== 'call') return sum;
    const carry = Math.exp(-input.dividendYield * Math.max(0,leg.timeToExpiry-expiry));
    return sum + leg.quantity * (input.model === 'american' ? Math.max(1,carry) : carry);
  }, 0);
  const sortedSpots = [...spotValues].sort((a, b) => a - b);
  const curve: WhatIfCurvePoint[] = [];
  let maxGainExpiry = -Infinity;
  let maxLossExpiry = Infinity;
  let maxGainTn = -Infinity;
  let maxLossTn = Infinity;

  for (const spot of sortedSpots) {
    const pt = evaluatePoint({ ...input, spot }, true);
    curve.push({
      spot,
      pnlT0: pt.pnlT0,
      pnlTn: pt.pnlTn,
      pnlExpiry: pt.pnlExpiry,
    });
    if (pt.pnlExpiry > maxGainExpiry) maxGainExpiry = pt.pnlExpiry;
    if (pt.pnlExpiry < maxLossExpiry) maxLossExpiry = pt.pnlExpiry;
    if (pt.pnlTn > maxGainTn) maxGainTn = pt.pnlTn;
    if (pt.pnlTn < maxLossTn) maxLossTn = pt.pnlTn;
  }

  return {
    minSpot,
    maxSpot,
    horizonDte: input.horizonDte,
    elapsedDays: Math.min(Math.max(input.elapsedDays, 0), input.horizonDte),
    ivShiftPts: input.ivShiftPts,
    positionScale,
    netEntryDebitPerUnit: atSpot.netEntryDebitPerUnit,
    netEntryDebitUsd: atSpot.netEntryDebitPerUnit * positionScale,
    maxGainExpiry: Number.isFinite(maxGainExpiry) ? maxGainExpiry : Number.NaN,
    unlimitedLossExpiry: callSlope < 0,
    maxLossExpiry: callSlope < 0 ? -Infinity : Number.isFinite(maxLossExpiry) ? maxLossExpiry : Number.NaN,
    maxGainTn: Number.isFinite(maxGainTn) ? maxGainTn : Number.NaN,
    maxLossTn: Number.isFinite(maxLossTn) ? maxLossTn : Number.NaN,
    atSpot,
    curve,
  };
}

export interface WhatIfHeatmapInput extends PricingMode {
  readonly referenceSpot: number;
  readonly legs: readonly WhatIfOptionLeg[];
  readonly rate: number;
  readonly dividendYield: number;
  /** Días calendario transcurridos (T+n) para evaluar toda la grilla 7×7 y la atribución. */
  readonly elapsedDays: number;
  readonly horizonDte: number;
  /** Punto objetivo para la atribución de Taylor (defaults: referenceSpot y 0 pts). */
  readonly targetSpot?: number;
  readonly targetIvShiftPts?: number;
  /** Override opcional de 1σ absoluto en precio; si se omite: referenceSpot * meanLegIv * sqrt(horizonYears). */
  readonly oneSigmaMoveAbs?: number;
  readonly contracts?: number;
  readonly contractMultiplier?: number;
  readonly minVolatility?: number;
  readonly secondsPerYear?: number;
  /** Celda seleccionada de la matriz 7×7; si existe toma `spotGrid[col]` e `ivShiftGridPts[row]` como objetivo. */
  readonly selectedCell?: { readonly row: number; readonly col: number } | null;
}

export interface WhatIfHeatmapCell {
  readonly attribution: WhatIfGreekPnlAttribution;
  readonly rowIndex: number;
  readonly colIndex: number;
  readonly ivShiftPts: number;
  readonly sigmaMultiplier: number;
  readonly spot: number;
  readonly pnlUsd: number;
  readonly ivClampedLegs: number;
}

export interface WhatIfGreekPnlAttribution {
  readonly referenceSpot: number;
  readonly targetSpot: number;
  readonly deltaSpot: number;
  readonly deltaIvPts: number;
  readonly elapsedDays: number;
  /** Signed P&L since entry at the initial spot, clock and IV. */
  readonly basePositionPnl: number;
  /** Seven Taylor contributions, excluding the residual. */
  readonly explainedPnl: number;
  /** Legacy name. Exact change since T+0 under the selected exercise model. */
  readonly totalBsmPnl: number;
  /** P&L total de la posición en el punto objetivo respecto al costo de entrada. */
  readonly totalPositionPnl: number;
  readonly deltaPnl: number;
  readonly gammaPnl: number;
  readonly thetaPnl: number;
  readonly vegaPnl: number;
  /** totalBsmPnl - (deltaPnl + gammaPnl + thetaPnl + vegaPnl) (Vanna/Volga/Charm/orden superior). */
  readonly residualPnl: number;
  readonly vommaPnl: number;
  readonly vannaPnl: number;
  readonly charmPnl: number;
  readonly extendedResidualPnl: number;
}

export interface WhatIfHeatmapAndAttributionResult {
  readonly isValid: boolean;
  readonly oneSigmaMoveAbs: number;
  readonly sigmaMultipliers: readonly number[];
  readonly spotGrid: readonly number[];
  readonly ivShiftGridPts: readonly number[];
  /** Matriz 7×7: rows = ΔIV (-15..+15), cols = Spot (-2σ..+2σ). */
  readonly cells: readonly (readonly WhatIfHeatmapCell[])[];
  readonly minPnlUsd: number;
  readonly maxPnlUsd: number;
  readonly attribution: WhatIfGreekPnlAttribution;
}

function buildNanHeatmapAttribution(): WhatIfGreekPnlAttribution {
  return {
    referenceSpot: Number.NaN,
    targetSpot: Number.NaN,
    deltaSpot: Number.NaN,
    deltaIvPts: Number.NaN,
    elapsedDays: Number.NaN,
    basePositionPnl: Number.NaN,
    explainedPnl: Number.NaN,
    totalBsmPnl: Number.NaN,
    totalPositionPnl: Number.NaN,
    deltaPnl: Number.NaN,
    gammaPnl: Number.NaN,
    thetaPnl: Number.NaN,
    vegaPnl: Number.NaN,
    residualPnl: Number.NaN,
    vommaPnl: NaN, vannaPnl: NaN, charmPnl: NaN, extendedResidualPnl: NaN,
  };
}

/**
 * Construye la matriz 2D 7×7 de P&L (rows = ΔIV en puntos, cols = Spot × σ) y la
 * atribución por celda usando una única base T+0. Una sonrisa sin soporte en
 * el objetivo conserva las demás celdas y deja sus contribuciones en NaN.
 */
export function buildWhatIfHeatmapAndAttribution(
  input: WhatIfHeatmapInput,
): WhatIfHeatmapAndAttributionResult {
  const contracts = input.contracts ?? 1;
  const contractMultiplier = input.contractMultiplier ?? DEFAULT_US_OPTION_MULTIPLIER;
  const minVolatility = input.minVolatility ?? DEFAULT_WHAT_IF_MIN_IV;
  const secondsPerYear = input.secondsPerYear ?? SECONDS_PER_YEAR_365;
  const positionScale = contracts * contractMultiplier;
  const netEntryDebitPerUnit = computeNetEntryDebitPerUnit(input.legs);

  const invalidResult = (): WhatIfHeatmapAndAttributionResult => ({
    isValid: false,
    oneSigmaMoveAbs: Number.NaN,
    sigmaMultipliers: [],
    spotGrid: [],
    ivShiftGridPts: [],
    cells: [],
    minPnlUsd: Number.NaN,
    maxPnlUsd: Number.NaN,
    attribution: buildNanHeatmapAttribution(),
  });

  const selectedCell = input.selectedCell ?? null;
  const invalidSelectedCell =
    selectedCell !== null &&
    (!Number.isInteger(selectedCell.row) ||
      !Number.isInteger(selectedCell.col) ||
      selectedCell.row < 0 ||
      selectedCell.row >= WHAT_IF_HEATMAP_IV_SHIFT_STEPS.length ||
      selectedCell.col < 0 ||
      selectedCell.col >= WHAT_IF_HEATMAP_SIGMA_STEPS.length);

  if (
    !isPositiveFinite(input.referenceSpot) ||
    !isPositiveFinite(contracts) ||
    !isPositiveFinite(contractMultiplier) ||
    !isPositiveFinite(minVolatility) ||
    !isPositiveFinite(secondsPerYear) ||
    !Number.isFinite(input.rate) ||
    !Number.isFinite(input.dividendYield) ||
    !Number.isFinite(input.elapsedDays) ||
    !Number.isFinite(input.horizonDte) || input.horizonDte < 0 ||
    input.legs.length === 0 ||
    !Number.isFinite(netEntryDebitPerUnit) ||
    invalidSelectedCell
  ) {
    return invalidResult();
  }

  const horizonYears =
    ((input.horizonDte > 0 ? input.horizonDte : 1) * SECONDS_PER_DAY) / secondsPerYear;
  let legIvSum = 0;
  let legIvCount = 0;
  for (const leg of input.legs) {
    if (isPositiveFinite(leg.iv)) {
      legIvSum += leg.iv;
      legIvCount += 1;
    }
  }
  const meanLegIv = legIvCount > 0 ? legIvSum / legIvCount : Number.NaN;
  const oneSigmaOverride = input.oneSigmaMoveAbs ?? Number.NaN;
  const oneSigmaMoveAbs = isPositiveFinite(oneSigmaOverride)
    ? oneSigmaOverride
    : input.referenceSpot * meanLegIv * Math.sqrt(horizonYears);

  if (!isPositiveFinite(oneSigmaMoveAbs)) {
    return invalidResult();
  }

  const sigmaMultipliers: readonly number[] = [...WHAT_IF_HEATMAP_SIGMA_STEPS];
  const ivShiftGridPts: readonly number[] = [...WHAT_IF_HEATMAP_IV_SHIFT_STEPS];
  const spotGrid: readonly number[] = sigmaMultipliers.map((step) =>
    Math.max(0.01, input.referenceSpot + step * oneSigmaMoveAbs),
  );

  const clampedElapsedDays = Math.min(Math.max(input.elapsedDays, 0), input.horizonDte);
  const elapsedYearsTn = (clampedElapsedDays * SECONDS_PER_DAY) / secondsPerYear;

  const targetSpot =
    selectedCell !== null
      ? (spotGrid[selectedCell.col] ?? Number.NaN)
      : (input.targetSpot ?? input.referenceSpot);
  const targetIvShiftPts =
    selectedCell !== null
      ? (ivShiftGridPts[selectedCell.row] ?? Number.NaN)
      : (input.targetIvShiftPts ?? 0);

  const baseT0 = evaluatePortfolioAtState(
    input.referenceSpot,
    input.legs,
    input.rate,
    input.dividendYield,
    0,
    0,
    netEntryDebitPerUnit,
    positionScale,
    minVolatility,
    input,
  );
  const targetSnap = evaluatePortfolioAtState(
    targetSpot,
    input.legs,
    input.rate,
    input.dividendYield,
    elapsedYearsTn,
    targetIvShiftPts / 100,
    netEntryDebitPerUnit,
    positionScale,
    minVolatility,
    input, true,
  );

  if (baseT0 === null || (targetSnap === null && input.stickyMode !== 'STICKY_DELTA')) {
    return invalidResult();
  }

  // Fixed-IV Greeks at the reference state. Smile motion, IV floors and
  // all omitted terms stay in the residual against the actual repricing.
  const explain = (target: PortfolioSnapshot | null, spot: number, shift: number): WhatIfGreekPnlAttribution => {
    const deltaSpot = spot - input.referenceSpot;
    const coordinates = {
      referenceSpot: input.referenceSpot, targetSpot: spot, deltaSpot, deltaIvPts: shift,
      elapsedDays: clampedElapsedDays, basePositionPnl: baseT0.pnlUsd,
    };
    if (!target || !Number.isFinite(target.pnlUsd)) {
      return { ...buildNanHeatmapAttribution(), ...coordinates };
    }
    const dVol = shift / 100;
    const deltaPnl = baseT0.deltaPerUnit * positionScale * deltaSpot;
    const gammaPnl = 0.5 * baseT0.gammaPerUnit * positionScale * deltaSpot * deltaSpot;
    // All kernels quote theta per 1/365 year, even with a custom scenario clock.
    const thetaPnl = baseT0.thetaDailyPerUnit * positionScale * (365 * elapsedYearsTn);
    const vegaPnl = baseT0.vegaPer1PctPerUnit * positionScale * shift;
    const vommaPnl = 0.5 * baseT0.vomma * positionScale * dVol ** 2;
    const vannaPnl = baseT0.vanna * positionScale * deltaSpot * dVol;
    const charmPnl = baseT0.charm * positionScale * deltaSpot * elapsedYearsTn;
    const basic = deltaPnl + gammaPnl + thetaPnl + vegaPnl;
    const explainedPnl = basic + vannaPnl + vommaPnl + charmPnl;
    // Subtract marks before scaling to avoid cancellation from a common entry debit.
    const totalBsmPnl = (target.valuePerUnit - baseT0.valuePerUnit) * positionScale;
    return {
      ...coordinates, totalBsmPnl, totalPositionPnl: target.pnlUsd,
      deltaPnl, gammaPnl, thetaPnl, vegaPnl, vannaPnl, vommaPnl, charmPnl,
      residualPnl: totalBsmPnl - basic, explainedPnl,
      extendedResidualPnl: totalBsmPnl - explainedPnl,
    };
  };

  const cells: WhatIfHeatmapCell[][] = [];
  let minPnlUsd = Number.POSITIVE_INFINITY;
  let maxPnlUsd = Number.NEGATIVE_INFINITY;

  for (let rowIndex = 0; rowIndex < ivShiftGridPts.length; rowIndex += 1) {
    const rowIvShiftPts = ivShiftGridPts[rowIndex] ?? Number.NaN;
    const rowCells: WhatIfHeatmapCell[] = [];
    for (let colIndex = 0; colIndex < spotGrid.length; colIndex += 1) {
      const cellSpot = spotGrid[colIndex] ?? Number.NaN;
      const snapshot = evaluatePortfolioAtState(
        cellSpot,
        input.legs,
        input.rate,
        input.dividendYield,
        elapsedYearsTn,
        rowIvShiftPts / 100,
        netEntryDebitPerUnit,
        positionScale,
        minVolatility,
        input, true,
      );
      const pnlUsd = snapshot !== null ? snapshot.pnlUsd : Number.NaN;
      const ivClampedLegs = snapshot !== null ? snapshot.ivClampedLegs : Number.NaN;
      if (Number.isFinite(pnlUsd)) {
        if (pnlUsd < minPnlUsd) {
          minPnlUsd = pnlUsd;
        }
        if (pnlUsd > maxPnlUsd) {
          maxPnlUsd = pnlUsd;
        }
      }
      rowCells.push({
        attribution: explain(snapshot, cellSpot, rowIvShiftPts),
        rowIndex,
        colIndex,
        ivShiftPts: rowIvShiftPts,
        sigmaMultiplier: sigmaMultipliers[colIndex] ?? Number.NaN,
        spot: cellSpot,
        pnlUsd,
        ivClampedLegs,
      });
    }
    cells.push(rowCells);
  }

  return {
    isValid: true,
    oneSigmaMoveAbs,
    sigmaMultipliers,
    spotGrid,
    ivShiftGridPts,
    cells,
    minPnlUsd: Number.isFinite(minPnlUsd) ? minPnlUsd : Number.NaN,
    maxPnlUsd: Number.isFinite(maxPnlUsd) ? maxPnlUsd : Number.NaN,
    attribution: explain(targetSnap, targetSpot, targetIvShiftPts),
  };
}
