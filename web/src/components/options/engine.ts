import { fmtNum } from '../../data/marketData';
import { CURRENT_CURRENCY_PREFIX } from './optionsEngineState';
export * from '../../../../src/core/options/planningEngine';
export { syncOptionEngineMarket, CURRENT_MARKET_IS_US, createMarketSnapshot, CURRENT_CURRENCY_PREFIX } from './optionsEngineState';

export const fk = (k: number) =>
  Number.isInteger(k) ? fmtNum(k, 0) : fmtNum(k, Math.abs(k * 10 - Math.round(k * 10)) < 1e-6 ? 1 : 2);
export const money = (v: number, decimals = 0, prefix: 'US$' | '$' = CURRENT_CURRENCY_PREFIX) =>
  Number.isFinite(v) ? `${v < 0 ? '-' : ''}${prefix}${fmtNum(Math.abs(v), decimals)}` : '—';
export const signedMoney = (v: number, prefix: 'US$' | '$' = CURRENT_CURRENCY_PREFIX) =>
  Number.isFinite(v) ? `${v > 0.5 ? '+' : v < -0.5 ? '-' : ''}${prefix}${fmtNum(Math.abs(v), 0)}` : '—';
export const pct = (p: number, decimals = 0) =>
  Number.isFinite(p) ? `${fmtNum(p * 100, decimals)}%` : '—';

/** Interpolación monótona cúbica (Fritsch–Carlson) en coordenadas de pantalla. */
export function monotonePath(pts: { x: number; y: number }[]): string {
  const n = pts.length;
  const p0 = pts[0];
  if (n < 2 || !p0 || !Number.isFinite(p0.x) || !Number.isFinite(p0.y)) return '';
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];
    if (!curr || !next) return '';
    const dxi = next.x - curr.x;
    dx[i] = dxi;
    m[i] = dxi !== 0 ? (next.y - curr.y) / dxi : 0;
  }
  const t: number[] = new Array<number>(n).fill(0);
  t[0] = m[0] ?? 0;
  t[n - 1] = m[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i++) {
    const mPrev = m[i - 1] ?? 0;
    const mCurr = m[i] ?? 0;
    t[i] = mPrev * mCurr <= 0 ? 0 : (mPrev + mCurr) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    const mi = m[i] ?? 0;
    if (mi === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const ti = t[i] ?? 0;
    const ti1 = t[i + 1] ?? 0;
    const a = ti / mi;
    const b = ti1 / mi;
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      t[i] = tau * a * mi;
      t[i + 1] = tau * b * mi;
    }
  }
  let d = `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];
    const dxi = dx[i];
    const ti = t[i];
    const ti1 = t[i + 1];
    if (!curr || !next || dxi === undefined || ti === undefined || ti1 === undefined) continue;
    const h = dxi / 3;
    d += ` C ${(curr.x + h).toFixed(1)} ${(curr.y + ti * h).toFixed(1)}, ${(next.x - h).toFixed(1)} ${(
      next.y -
      ti1 * h
    ).toFixed(1)}, ${next.x.toFixed(1)} ${next.y.toFixed(1)}`;
  }
  return d;
}
