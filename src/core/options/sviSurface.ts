import { diagnoseRiskNeutralGrid, type QDiagnostics } from './riskNeutralDiagnostics.js';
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

type Poly = readonly bigint[];
type Scaled = { readonly a: bigint; readonly b: bigint; readonly m: bigint;
  readonly rho: bigint; readonly sigma: bigint };

// A finite binary64 is an integer times a power of two. Align all parameters to
// one denominator q, so even a subnormal input survives polynomial products.
function scale(slices: readonly SviParams[]) {
  const view = new DataView(new ArrayBuffer(8));
  const parts = slices.map(s => [s.a, s.b, s.m, s.rho, s.sigma].map(value => {
    view.setFloat64(0, value);
    const bits = view.getBigUint64(0);
    const exponent = Number((bits >> 52n) & 2047n);
    const fraction = bits & ((1n << 52n) - 1n);
    const significand = exponent === 0 ? fraction : fraction + (1n << 52n);
    return { mantissa: value < 0 ? -significand : significand,
      power: value === 0 ? 0 : Math.max(1, exponent) - 1075 };
  }));
  const shift = -Math.min(0, ...parts.flat().map(v => v.power));
  const q = 1n << BigInt(shift);
  const scaled = parts.map(row => {
    const [a, b, m, rho, sigma] = row.map(v => v.mantissa << BigInt(v.power + shift));
    if (a === undefined || b === undefined || m === undefined || rho === undefined || sigma === undefined)
      throw new Error('Incomplete SVI coordinates');
    return { a, b, m, rho, sigma };
  });
  return { scaled, q };
}

function inDomain({ a, b, m, rho, sigma }: SviParams): boolean {
  return [a,b,m,rho,sigma].every(Number.isFinite) && sigma > 0 && b >= 0 && Math.abs(rho) < 1;
}

function admissible({ a, b, rho, sigma }: Scaled, q: bigint): boolean {
  // Strict wing slope and positive minimum total variance. Only square when a <= 0.
  const q2 = q*q;
  return b*(q + (rho < 0n ? -rho : rho)) < 2n*q2 &&
    (a > 0n || b*b*sigma*sigma*(q2-rho*rho) > a*a*q2*q2);
}

function plus(a: Poly, b: Poly, factor = 1n): bigint[] {
  return Array.from({ length: Math.max(a.length, b.length) },
    (_, i) => (a[i] ?? 0n) + factor * (b[i] ?? 0n));
}

function product(...terms: Poly[]): Poly {
  return terms.reduce((a, b) => {
    const c = Array<bigint>(a.length + b.length - 1).fill(0n);
    a.forEach((u, i) => {
      b.forEach((v, j) => { c[i+j] = (c[i+j] ?? 0n) + u*v; });
    });
    return c;
  });
}

// x = exp(asinh((k-m)/sigma)) spans (0,+inf). K/q = 2x k, W/q³ = 2x w.
function coordinates({ a, b, m, rho, sigma }: Scaled, q: bigint) {
  return {
    K: [-sigma, 2n*m, sigma],
    W: [b*sigma*(q-rho), 2n*a*q*q, b*sigma*(q+rho)],
  };
}

// x=t/(1-t). Multiply all Bernstein coefficients by n! to avoid division.
function bernstein(p: Poly): bigint[] {
  let weight = 1n;
  for (let i = 2; i < p.length; i++) weight *= BigInt(i);
  return p.map((v, i) => {
    if (i > 0) weight = weight*BigInt(i)/BigInt(p.length-i);
    return v*weight;
  });
}

// Certify p>=0 OR q>=0 pointwise. At each de Casteljau split we omit the
// divisions by two and align each child to the common positive factor 2^n.
function certify(polys: readonly Poly[], depth = 0): boolean {
  if (polys.some(p => p.every(v => v >= 0n))) return true;
  if (depth >= 48 || polys.every(p => (p[0] ?? 0n) < 0n)) return false;
  const halves = polys.map(p => {
    let row = [...p];
    const left = [], right = [];
    while (row.length) {
      const shift = BigInt(row.length-1);
      left.push((row[0] ?? 0n) << shift);
      right.unshift((row[row.length-1] ?? 0n) << shift);
      row = row.slice(1).map((v, i) => v+(row[i] ?? 0n));
    }
    return { left, right };
  });
  return certify(halves.map(h => h.left), depth+1) && certify(halves.map(h => h.right), depth+1);
}

export function sviButterflyFree(s: SviParams): boolean {
  if (!inDomain(s)) return false;
  const { scaled: [slice], q } = scale([s]);
  if (!slice || !admissible(slice,q)) return false;
  const { b, rho, sigma } = slice;
  if (b === 0n) return true;
  const { K, W } = coordinates(slice,q);
  const D = [1n,0n,1n], P = [b*(rho-q),0n,b*(rho+q)]; // w' = P/(q² D)
  // Clear denominators in 16 (2x w)² D³ g(k) by multiplying by sigma*q^10.
  const A = plus(product([2n],W,D), product(K,P), -1n);
  const q4 = q**4n;
  const g = plus(plus(product([4n*sigma*q4],A,A,D),
    product([sigma],P,P,W,plus(W,[0n,8n*q**3n]),D), -1n),
    product([0n,0n,0n,64n*b*q4],W,W));
  return certify([bernstein(g)]);
}

export function sviCalendarFree(near: SviParams, far: SviParams): boolean {
  if (!inDomain(near) || !inDomain(far)) return false;
  const { scaled: [n,f], q } = scale([near,far]);
  if (!n || !f || !admissible(n,q) || !admissible(f,q)) return false;
  if (n.b === f.b && n.m === f.m && n.sigma === f.sigma && n.rho === f.rho)
    return n.a <= f.a;
  const { K, W } = coordinates(n,q);
  const { a,b,m,sigma,rho } = f;
  const y = plus(K,[0n,2n*m],-1n);
  // 2x q³ (w_far-w_near) = L + b*q sqrt(y²+(2x sigma)²).
  const L = plus(plus([0n,2n*a*q*q],y,b*rho),W,-1n);
  const squared = plus(product([b*b*q*q],plus(product(y,y),[0n,0n,4n*sigma*sigma])),product(L,L),-1n);
  return certify([bernstein(L),bernstein(squared)]);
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
      const densityAtStrike = (strike: number): number => {
        if (!svi || !butterflyFree || !(strike > 0) || !Number.isFinite(strike)) return NaN;
        const k = Math.log(strike)-Math.log(F);
        const sd = Math.sqrt(evaluateSviTotalVariance(k,svi));
        const d2 = -k/sd-sd/2;
        return evaluateSviButterflyG(k,svi)*Math.exp(-d2*d2/2)/(Math.sqrt(2*Math.PI)*strike*sd);
      };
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
        densityAtStrike,
        /** Per expiry only. Calendar validity remains a separate surface property. */
        diagnostics(strikes: readonly number[]): QDiagnostics {
          const density = strikes.map(densityAtStrike);
          if (!svi || !butterflyFree || strikes.length < 2)
            return diagnoseRiskNeutralGrid([], [], F);
          // E[S 1(S>K)] = C(K) - K*C'(K), with undiscounted C.
          // Evaluate the two tails directly to avoid subtracting from 1 or F.
          const wing = (strike: number, side: -1 | 1) => {
            const k = Math.log(strike)-Math.log(F);
            const sd = Math.sqrt(evaluateSviTotalVariance(k,svi));
            const d2 = -k/sd-sd/2;
            const slope = svi.b*(svi.rho+(k-svi.m)/Math.hypot(k-svi.m,svi.sigma));
            const correction = side*Math.exp(-d2*d2/2)*slope/(2*sd*Math.sqrt(2*Math.PI));
            return { mass: normCdf(side*d2)-correction,
              moment: F*normCdf(side*(d2+sd))-strike*correction };
          };
          const left = wing(strikes[0] ?? NaN,-1), right = wing(strikes.at(-1) ?? NaN,1);
          return diagnoseRiskNeutralGrid(strikes,density,F,density,{
            leftMass: left.mass, rightMass: right.mass, leftMoment: left.moment, rightMoment: right.moment,
          });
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
