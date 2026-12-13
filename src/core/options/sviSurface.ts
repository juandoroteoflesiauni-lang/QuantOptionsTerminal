import { normCdf } from './math.js';
import {
  calibrateSviQuasiExplicit, evaluateSviButterflyG, evaluateSviTotalVariance,
  type SviParams, type OptionSliceIvNode,
} from '../ggal/dualDensity.js';

export interface SviExpiry {
  readonly timeToExpiryYears: number;
  readonly forwardPrice: number;
  readonly nodes: readonly OptionSliceIvNode[];
}

type Poly = readonly number[]; // ascending powers
function plus(a: Poly, b: Poly, factor = 1): number[] {
  return Array.from({ length: Math.max(a.length, b.length) },
    (_, i) => (a[i] ?? 0) + factor * (b[i] ?? 0));
}

function product(...terms: Poly[]): Poly {
  return terms.reduce((a, b) => {
    const c = Array<number>(a.length + b.length - 1).fill(0);
    a.forEach((u, i) => {
      b.forEach((v, j) => { c[i+j] = (c[i+j] ?? NaN) + u*v; });
    });
    return c;
  });
}

// x = exp(asinh((k-m)/sigma)) spans (0,+inf). K = 2x k, W = 2x w.
// Under x=t/(1-t), multiplying by (1-t)^n gives a Bernstein polynomial.
function coordinates({ a, b, m, rho, sigma }: SviParams) {
  return {
    K: [-sigma, 2*m, sigma],
    W: [b*sigma*(1-rho), 2*a, b*sigma*(1+rho)],
  };
}

function bernstein(p: Poly): number[] {
  let choose = 1;
  return p.map((v, i) => {
    if (i > 0) choose *= (p.length-i)/i;
    return v/choose;
  });
}

// Certify p>=0 OR q>=0 pointwise by convex hulls and de Casteljau.
// Fail closed if a sign cannot be resolved, including overflow.
function certify(polys: readonly Poly[], depth = 0): boolean {
  if (polys.some(p => !p.every(Number.isFinite))) return false;
  if (polys.some(p => p.every(v => v >= 0))) return true;
  if (depth >= 48 || polys.every(p => (p[0] ?? NaN) < 0)) return false;
  const halves = polys.map(p => {
    let row = [...p];
    const left = [], right = [];
    while (row.length) {
      left.push((row[0] ?? NaN));
      right.unshift((row[row.length-1] ?? NaN));
      row = row.slice(1).map((v, i) => (v+(row[i] ?? NaN))/2);
    }
    return { left, right };
  });
  return certify(halves.map(h => h.left), depth+1) && certify(halves.map(h => h.right), depth+1);
}

export function sviButterflyFree(s: SviParams): boolean {
  const { a, b, rho, sigma, m } = s;
  if (![a,b,rho,sigma,m].every(Number.isFinite) || sigma <= 0 || b < 0 ||
      Math.abs(rho) >= 1 || b*(1+Math.abs(rho)) >= 2 ||
      a+b*sigma*Math.sqrt(1-rho*rho) <= 0) return false;
  const { K, W } = coordinates(s);
  const D = [1,0,1], P = [b*(rho-1),0,b*(rho+1)]; // w' = P/D
  // Numerator of 16 W² D³ g(k)
  const A = plus(product([2],W,D), product(K,P), -1);
  const g = plus(plus(product([4],A,A,D), product(P,P,W,plus(W,[0,8]),D), -1),
    product([0,0,0,64*b/sigma],W,W));
  return certify([bernstein(g)]);
}

export function sviCalendarFree(near: SviParams, far: SviParams): boolean {
  if (near.b === far.b && near.m === far.m && near.sigma === far.sigma && near.rho === far.rho)
    return near.a <= far.a;
  const { K, W } = coordinates(near);
  const { a,b,m,sigma,rho } = far;
  const y = plus(K,[0,2*m],-1);
  // 2x (w_far-w_near) = L + b sqrt(y²+(2x sigma)²).
  const L = plus(plus([0,2*a],y,b*rho),W,-1);
  const squared = plus(product([b*b],plus(product(y,y),[0,0,4*sigma*sigma])),product(L,L),-1);
  return b >= 0 && sigma > 0 && certify([bernstein(L),bernstein(squared)]);
}

export function calibrateSviSurface(market: 'US' | 'BYMA', expiries: readonly SviExpiry[]) {
  const slices = [...expiries].sort((a,b) => a.timeToExpiryYears-b.timeToExpiryYears)
    .map(({ forwardPrice: F, timeToExpiryYears: T, nodes }) => {
      const clean = nodes.filter(n => Number.isFinite(n.strike) && n.strike > 0 &&
        Number.isFinite(n.ivDecimal) && n.ivDecimal > 0);
      const valid = Number.isFinite(F) && F > 0 && Number.isFinite(T) && T > 0 &&
        new Set(clean.map(n => n.strike)).size >= 5;
      const firstIv = clean[0]?.ivDecimal ?? NaN;
      const flat = valid && clean.every(n => n.ivDecimal === firstIv);
      const { svi, rmse } = flat
        ? { svi: { a: firstIv**2*T, b: 0, rho: 0, m: 0, sigma: 1 }, rmse: 0 }
        : calibrateSviQuasiExplicit(F,T,valid ? clean : []);
      const butterflyFree = svi !== null && sviButterflyFree(svi);
      return {
        forwardPrice: F, timeToExpiryYears: T, svi, rmse, butterflyFree,
        /** k = ln(strike/forward). */
        evaluateSviIvAtStrike(k: number): number {
          return svi && butterflyFree && Number.isFinite(k) ? Math.sqrt(evaluateSviTotalVariance(k,svi)/T) : NaN;
        },
        /** Q masses on exactly the FHS bins, from the strike derivative of the call. */
        binMass(strikes: readonly number[]): number[] {
          if (!svi || !butterflyFree || strikes.some((x,i) =>
            !(x > 0) || !Number.isFinite(x) || (i > 0 && x <= (strikes[i-1] ?? NaN))))
            return Array<number>(strikes.length+1).fill(NaN);
          const tails = [{ cdf: 0, survival: 1 },...strikes.map(strike => {
            const k = Math.log(strike)-Math.log(F);
            const sd = Math.sqrt(evaluateSviTotalVariance(k,svi));
            const d2 = -k/sd-sd/2;
            const slope = svi.b*(svi.rho+(k-svi.m)/Math.hypot(k-svi.m,svi.sigma));
            const adjustment = Math.exp(-d2*d2/2)*slope/(2*sd*Math.sqrt(2*Math.PI));
            return { cdf: normCdf(-d2)+adjustment, survival: normCdf(d2)-adjustment };
          }),{ cdf: 1, survival: 0 }];
          return tails.slice(1).map((upper,i) => {
            const lower = tails[i];
            if (!lower) return NaN;
            return lower.cdf > .5 ? lower.survival-upper.survival : upper.cdf-lower.cdf;
          });
        },
        /** Undiscounted BL density per unit of terminal price, including both raw SVI wings. */
        densityAtStrike(strike: number): number {
          if (!svi || !butterflyFree || !(strike > 0) || !Number.isFinite(strike)) return NaN;
          const k = Math.log(strike)-Math.log(F);
          const sd = Math.sqrt(evaluateSviTotalVariance(k,svi));
          const d2 = -k/sd-sd/2;
          return evaluateSviButterflyG(k,svi)*Math.exp(-d2*d2/2)/(Math.sqrt(2*Math.PI)*strike*sd);
        },
      };
    });
  const butterflyFree = slices.length > 0 && slices.every(s => s.butterflyFree);
  const calendarFree = slices.length > 0 && slices.every((s,i) => {
    const prev = slices[i-1];
    return s.svi !== null && (!prev || (prev.svi !== null &&
      s.timeToExpiryYears > prev.timeToExpiryYears && sviCalendarFree(prev.svi,s.svi)));
  });
  return { market, slices, butterflyFree, calendarFree, valid: butterflyFree && calendarFree };
}
