import { normCdf } from '../options/math.js';
import { validateOhlcvBars } from './mtfStructure.js';
import type { Bar } from '../types.js';

type Candle = Omit<Bar, 'vw'>;
export interface EffortState {
  readonly history: readonly Candle[];
  readonly atr: number;
  readonly count: number;
}
export const EMPTY_EFFORT: EffortState = { history: [], atr: Number.NaN, count: 0 };

function median(values: readonly number[]): number {
  const xs = [...values].sort((a, b) => a - b);
  const a = xs[Math.floor((xs.length - 1) / 2)];
  const b = xs[Math.floor(xs.length / 2)];
  return a === undefined || b === undefined ? Number.NaN : (a + b) / 2;
}

const unit = (x: number): number => Math.min(1, Math.max(0, x));

/** La referencia usa exclusivamente barras anteriores. ATR se actualiza después de clasificar. */
export function advanceEffort(state: EffortState, bar: Candle, levels: readonly number[], warmup = 20) {
  const { history, atr, count } = state;
  const prev = history[history.length - 1];
  const range = bar.high - bar.low;
  const tr = prev === undefined ? range : Math.max(range, Math.abs(bar.high - prev.close), Math.abs(bar.low - prev.close));
  const valid = [bar.open, bar.close, bar.high, bar.low, bar.volume].every(Number.isFinite) &&
    bar.volume > 0 && bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close);
  const next: EffortState = valid ? {
    count: count + 1, history: [...history, bar].slice(-warmup),
    atr: count === 0 ? tr : atr + (tr - atr) / Math.min(14, count + 1),
  } : EMPTY_EFFORT;
  const ready = valid && history.length === warmup && count >= 14;
  const priorAtr = count >= 14 && atr > 0 ? atr : Number.NaN;
  const clv = range > 0 ? (2 * bar.close - bar.low - bar.high) / range : Number.NaN;
  const body = bar.close - bar.open;
  let rvolZ = Number.NaN;
  let buyFraction = Number.NaN;
  if (ready) {
    const bodies = history.map(b => b.close - b.open);
    const center = bodies.reduce((sum, x) => sum + x, 0) / warmup;
    const sigma = Math.sqrt(bodies.reduce((sum, x) => sum + (x - center) ** 2, 0) / warmup);
    const z = body === 0 ? clv * range / priorAtr :
      sigma > 0 && !bodies.every(x => x === bodies[0]) ? body / sigma : Number.NaN;
    if (Number.isFinite(z)) buyFraction = normCdf(z);
    const logs = history.map(b => Math.log(b.volume));
    const m = median(logs);
    const mad = median(logs.map(x => Math.abs(x - m)));
    if (mad > 0) rvolZ = (Math.log(bar.volume) - m) / (1.4826 * mad);
  }
  const distances = levels.filter(Number.isFinite).map(p => Math.max(0, bar.low - p, p - bar.high));
  const distance = distances.length > 0 ? Math.min(...distances) / priorAtr : Number.NaN;
  const size = Math.abs(body) / priorAtr;
  const absorption = rvolZ >= 2 && size <= 0.35 && Math.abs(clv) >= 0.6 && distance <= 0.25;
  // Las cuatro rampas saturan en los umbrales de la señal binaria.
  const effortVsResultScore = unit(rvolZ / 2) * unit(2 - size / 0.35) *
    unit(Math.abs(clv) / 0.6) * unit(2 - distance / 0.25);
  const barDeltaBvc = (2 * buyFraction - 1) * bar.volume;
  return { next, priorAtr, row: { time: bar.time, buyFraction, sellFraction: 1 - buyFraction,
    barDeltaBvc, rvolZ, absorption, effortVsResultScore } };
}

export function computeBulkVolumeClassification(bars: readonly Bar[], options: {
  readonly asOfUtcSec: number;
  readonly barSeconds: number;
  readonly warmup?: number;
  readonly levels?: readonly { price: number; activeFromUtcSec: number }[];
}) {
  validateOhlcvBars(bars, 'bars');
  const warmup = options.warmup ?? 20;
  if (!Number.isSafeInteger(warmup) || warmup < 2 || !Number.isSafeInteger(options.barSeconds) ||
      options.barSeconds <= 0 || !Number.isSafeInteger(options.asOfUtcSec) || Math.abs(options.asOfUtcSec) > 1e11)
    throw new RangeError('Invalid BVC window or UTC seconds');
  let state = EMPTY_EFFORT;
  let cvd = Number.NaN;
  const rows = bars.filter(b => b.time + options.barSeconds <= options.asOfUtcSec).map(b => {
    const levels = options.levels?.filter(l => l.activeFromUtcSec <= b.time).map(l => l.price) ??
      [Math.max(...state.history.map(x => x.high)), Math.min(...state.history.map(x => x.low))];
    const step = advanceEffort(state, b, levels, warmup);
    state = step.next;
    cvd = Number.isFinite(cvd) ? cvd + step.row.barDeltaBvc : step.row.barDeltaBvc;
    return { ...step.row, volume: b.volume, cvdBvc: cvd };
  });
  const tail = rows.slice(-24);
  const alignment = tail.length === 24 ? tail.reduce((s, r) => s + r.buyFraction * r.volume, 0) /
    tail.reduce((s, r) => s + r.volume, 0) : Number.NaN;
  const absorptionScore = rows.length >= 3 ? rows.slice(-3).reduce((s, r) => s + r.effortVsResultScore, 0) / 3 : Number.NaN;
  return { rows, alignment, absorptionScore, slopeSign: Math.sign(alignment - 0.5) };
}
