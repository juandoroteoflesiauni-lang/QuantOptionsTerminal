/**
 * Pieza F3-1 — Etiquetado Causal de Horizonte y Triple Barrera con Resolución Explícita (`resolveUtcSec`).
 *
 * Garantías de causalidad (DR-3 / DR-7):
 *  - `volDailyEntry` en el índice `t` depende exclusivamente de `bars[0..t]` (jamás de barras futuras).
 *  - En `BYMA_LITE`, delega la volatilidad escalada por tiempo a `computeTimeScaledVolatility`
 *    (`src/core/econometrics/`) sobre hasta `60` sesiones para no sesgar ante días sin volumen.
 *  - La triple barrera evalúa secuencialmente `t + 1 .. t + H` y registra el `resolveIndex` exacto
 *    del primer toque (o `t + H` si expira en la barrera vertical), garantizando que el purging
 *    dinámico por `resolve_dates` en `validation_harness` elimine toda fuga de información.
 *  - Cero fallbacks que oculten `NaN`.
 */

import {
  computeTimeScaledVolatility,
  isValidOhlcBar,
  isValidPreTradeUtcSec,
  type BymaLiteBarInput,
} from '../econometrics/index.js';
import {
  isDirectionalHorizon,
  toDtoNullable,
  type CausalHorizonLabel,
  type CausalHorizonLabelDto,
  type ComputeCausalHorizonLabelsOptions,
  type DirectionalBarInput,
  type DirectionalEntryMode,
  type DirectionalHorizon,
  type DirectionalSide,
  type DirectionalUniverse,
} from './types.js';

export const US_VOLATILITY_WINDOW_RETURNS = 20;
export const BYMA_LITE_VOLATILITY_MAX_SESSIONS = 60;
export const BYMA_LITE_MIN_TRADED_INTERVALS = 10;
export const DEFAULT_TRIPLE_BARRIER_UPPER_MULT = 1.5;
export const DEFAULT_TRIPLE_BARRIER_LOWER_MULT = 1.5;

function normalizeZero(x: number): number {
  return Object.is(x, -0) ? 0 : x;
}

export function isValidDirectionalUtcSec(value: number): boolean {
  return isValidPreTradeUtcSec(value) && value > 0;
}

export function isValidNonMissingDirectionalBar(bar: DirectionalBarInput): boolean {
  if (bar.isMissingBar === true) {
    return false;
  }
  if (!isValidDirectionalUtcSec(bar.timestampUtcSec)) {
    return false;
  }
  if (!isValidOhlcBar(bar)) {
    return false;
  }
  return Number.isFinite(bar.volume) && bar.volume >= 0;
}

/**
 * Conversión aritmética pura (algoritmo civil-from-days de Hinnant) de segundos UTC a `YYYY-MM-DD`,
 * sin instanciar `Date` ni consultar zona horaria local.
 */
function utcSecToIsoDatePure(timestampUtcSec: number): string {
  if (!isValidDirectionalUtcSec(timestampUtcSec)) {
    return '';
  }
  const z = Math.floor(timestampUtcSec / 86_400) + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const year = y + (m <= 2 ? 1 : 0);
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  return `${String(year)}-${mm}-${dd}`;
}

/**
 * Estima la volatilidad diaria causal (`volDailyEntry`) en `endIndex` inspeccionando
 * única y exclusivamente `bars[0..endIndex]`.
 */
export function computeCausalDailyVolatility(
  bars: readonly DirectionalBarInput[],
  endIndex: number,
  universe: DirectionalUniverse,
): number {
  if (!Number.isInteger(endIndex) || endIndex < US_VOLATILITY_WINDOW_RETURNS || endIndex >= bars.length) {
    return Number.NaN;
  }

  if (universe === 'BYMA_LITE') {
    const winStart = Math.max(0, endIndex - (BYMA_LITE_VOLATILITY_MAX_SESSIONS - 1));
    const mapped: BymaLiteBarInput[] = [];
    for (let i = winStart; i <= endIndex; i += 1) {
      const bar = bars[i];
      if (bar === undefined || !isValidDirectionalUtcSec(bar.timestampUtcSec)) {
        return Number.NaN;
      }
      if (i > winStart) {
        const prev = bars[i - 1];
        if (prev === undefined || bar.timestampUtcSec <= prev.timestampUtcSec) {
          return Number.NaN;
        }
      }
      const isOfficial = bar.isOfficialTradingDay === undefined ? true : bar.isOfficialTradingDay;
      const isMissing = bar.isMissingBar === true;

      let notionalArs = 0;
      if (isOfficial && !isMissing) {
        if (!isValidOhlcBar(bar) || !Number.isFinite(bar.volume) || bar.volume < 0) {
          return Number.NaN;
        }
        if (bar.notionalVolumeArs !== undefined && bar.notionalVolumeArs !== null) {
          if (!Number.isFinite(bar.notionalVolumeArs) || bar.notionalVolumeArs < 0) {
            return Number.NaN;
          }
          notionalArs = bar.notionalVolumeArs;
        } else {
          notionalArs = bar.volume === 0 ? 0 : bar.volume * bar.close;
        }
      }

      const cclVal =
        bar.cclRate !== undefined && bar.cclRate !== null ? bar.cclRate : Number.NaN;

      mapped.push({
        dateIso: utcSecToIsoDatePure(bar.timestampUtcSec),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        notionalVolumeArs: notionalArs,
        cclRate: cclVal,
        isOfficialTradingDay: isOfficial,
        isMissingBar: isMissing,
      });
    }

    const tsResult = computeTimeScaledVolatility(mapped);
    if (
      tsResult.observationCount < BYMA_LITE_MIN_TRADED_INTERVALS ||
      !Number.isFinite(tsResult.sigmaTimeScaledDaily) ||
      tsResult.sigmaTimeScaledDaily <= 0
    ) {
      return Number.NaN;
    }
    return normalizeZero(tsResult.sigmaTimeScaledDaily);
  }

  // US_FULL y ADR_DUAL: desvío estándar muestral (ddof=1) sobre 20 log-retornos cerrados [endIndex-20 .. endIndex]
  const winStart = endIndex - US_VOLATILITY_WINDOW_RETURNS;
  const firstBar = bars[winStart];
  if (firstBar === undefined || !isValidNonMissingDirectionalBar(firstBar)) {
    return Number.NaN;
  }

  const logReturns: number[] = [];
  let sumR = 0;
  let prevBar = firstBar;

  for (let i = winStart + 1; i <= endIndex; i += 1) {
    const currBar = bars[i];
    if (
      currBar === undefined ||
      !isValidNonMissingDirectionalBar(currBar) ||
      currBar.timestampUtcSec <= prevBar.timestampUtcSec
    ) {
      return Number.NaN;
    }
    const r = Math.log(currBar.close / prevBar.close);
    if (!Number.isFinite(r)) {
      return Number.NaN;
    }
    logReturns.push(r);
    sumR += r;
    prevBar = currBar;
  }

  const n = logReturns.length;
  if (n !== US_VOLATILITY_WINDOW_RETURNS) {
    return Number.NaN;
  }

  const meanR = sumR / n;
  let sqDiffSum = 0;
  for (let k = 0; k < n; k += 1) {
    const r = logReturns[k];
    if (r === undefined) {
      return Number.NaN;
    }
    const d = r - meanR;
    sqDiffSum += d * d;
  }

  const variance = sqDiffSum / (n - 1);
  if (!Number.isFinite(variance) || variance <= 0) {
    return Number.NaN;
  }

  const sigma = Math.sqrt(variance);
  return Number.isFinite(sigma) && sigma > 0 ? normalizeZero(sigma) : Number.NaN;
}

/**
 * Computa etiquetas de horizonte swing (`2 | 5 | 10 | 15` sesiones) con triple barrera causal
 * y resolución explícita (`resolveIndex`, `resolveUtcSec`) para purging dinámico exacto.
 */
export function computeCausalHorizonLabels(
  bars: readonly DirectionalBarInput[],
  horizonBars: DirectionalHorizon,
  options?: ComputeCausalHorizonLabelsOptions,
): readonly CausalHorizonLabel[] {
  if (!isDirectionalHorizon(horizonBars)) {
    throw new RangeError(`Invalid horizonBars: ${String(horizonBars)}. Expected 2, 5, 10, or 15.`);
  }
  if (bars.length === 0) {
    return [];
  }

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (bar === undefined || !isValidDirectionalUtcSec(bar.timestampUtcSec)) {
      throw new RangeError(
        `Invalid timestampUtcSec at bar index ${String(i)}; must be positive integer UTC seconds.`,
      );
    }
    if (i > 0) {
      const prev = bars[i - 1];
      if (prev !== undefined && bar.timestampUtcSec <= prev.timestampUtcSec) {
        throw new RangeError(
          `Non-monotonic timestampUtcSec at bar index ${String(i)} (${String(bar.timestampUtcSec)} <= ${String(prev.timestampUtcSec)}).`,
        );
      }
    }
  }

  const universe: DirectionalUniverse =
    options?.universe === undefined ? 'US_FULL' : options.universe;
  const entryMode: DirectionalEntryMode =
    options?.entryMode === undefined ? 'CLOSE_TO_CLOSE' : options.entryMode;
  const roundTripCostBps =
    options?.roundTripCostBps === undefined ? 0 : options.roundTripCostBps;
  const upperMult =
    options?.upperBarrierMult === undefined
      ? DEFAULT_TRIPLE_BARRIER_UPPER_MULT
      : options.upperBarrierMult;
  const lowerMult =
    options?.lowerBarrierMult === undefined
      ? DEFAULT_TRIPLE_BARRIER_LOWER_MULT
      : options.lowerBarrierMult;
  const enableTripleBarrier =
    options?.enableTripleBarrier === undefined ? true : options.enableTripleBarrier;

  const validCost = Number.isFinite(roundTripCostBps) && roundTripCostBps >= 0;
  const validBarrierMults =
    Number.isFinite(upperMult) && upperMult > 0 && Number.isFinite(lowerMult) && lowerMult > 0;
  const sqrtH = Math.sqrt(horizonBars);

  const labels: CausalHorizonLabel[] = [];

  for (let t = 0; t + horizonBars < bars.length; t += 1) {
    const entryBar = bars[t];
    const nextBar = bars[t + 1];
    const verticalBar = bars[t + horizonBars];
    if (entryBar === undefined || nextBar === undefined || verticalBar === undefined) {
      continue;
    }

    const volDailyEntry = computeCausalDailyVolatility(bars, t, universe);

    let entryPrice = Number.NaN;
    if (entryMode === 'CLOSE_TO_CLOSE') {
      if (isValidNonMissingDirectionalBar(entryBar)) {
        entryPrice = entryBar.close;
      }
    } else {
      if (isValidNonMissingDirectionalBar(nextBar)) {
        entryPrice = nextBar.open;
      }
    }

    let resolveIndex = t + horizonBars;
    let tripleBarrierOutcome: DirectionalSide = 0;
    let pathCorrupted = false;

    const canEvaluateBarriers =
      enableTripleBarrier &&
      validBarrierMults &&
      Number.isFinite(entryPrice) &&
      entryPrice > 0 &&
      Number.isFinite(volDailyEntry) &&
      volDailyEntry > 0;

    if (canEvaluateBarriers) {
      const horizonVol = volDailyEntry * sqrtH;
      const upperBarrier = upperMult * horizonVol;
      const lowerBarrier = lowerMult * horizonVol;

      for (let k = t + 1; k <= t + horizonBars; k += 1) {
        const stepBar = bars[k];
        if (stepBar === undefined) {
          pathCorrupted = true;
          break;
        }
        if (stepBar.isMissingBar === true) {
          continue;
        }
        if (!isValidOhlcBar(stepBar) || !Number.isFinite(stepBar.volume) || stepBar.volume < 0) {
          pathCorrupted = true;
          resolveIndex = k;
          tripleBarrierOutcome = 0;
          break;
        }

        const upLog = Math.log(stepBar.high / entryPrice);
        const dnLog = Math.log(stepBar.low / entryPrice);
        const hitUpper = upLog >= upperBarrier;
        const hitLower = dnLog <= -lowerBarrier;

        if (hitUpper && !hitLower) {
          resolveIndex = k;
          tripleBarrierOutcome = 1;
          break;
        }
        if (hitLower && !hitUpper) {
          resolveIndex = k;
          tripleBarrierOutcome = -1;
          break;
        }
        if (hitUpper && hitLower) {
          const closeLog = Math.log(stepBar.close / entryPrice);
          resolveIndex = k;
          tripleBarrierOutcome =
            closeLog >= upperBarrier ? 1 : closeLog <= -lowerBarrier ? -1 : 0;
          break;
        }
      }
    } else {
      for (let k = t + 1; k <= t + horizonBars; k += 1) {
        const stepBar = bars[k];
        if (stepBar === undefined) {
          pathCorrupted = true;
          break;
        }
        if (stepBar.isMissingBar === true) {
          continue;
        }
        if (!isValidOhlcBar(stepBar) || !Number.isFinite(stepBar.volume) || stepBar.volume < 0) {
          pathCorrupted = true;
          break;
        }
      }
    }

    const resolveBar = bars[resolveIndex];
    const resolveUtcSec =
      resolveBar === undefined ? Number.NaN : resolveBar.timestampUtcSec;

    const exitPrice =
      !pathCorrupted &&
      resolveBar !== undefined &&
      isValidNonMissingDirectionalBar(resolveBar)
        ? resolveBar.close
        : Number.NaN;

    const pricesValid =
      !pathCorrupted &&
      (!enableTripleBarrier || validBarrierMults) &&
      Number.isFinite(entryPrice) &&
      entryPrice > 0 &&
      Number.isFinite(exitPrice) &&
      exitPrice > 0;

    const grossLogReturn = pricesValid
      ? normalizeZero(Math.log(exitPrice / entryPrice))
      : Number.NaN;

    const grossSimpleReturnBps = pricesValid
      ? normalizeZero(((exitPrice - entryPrice) / entryPrice) * 1e4)
      : Number.NaN;

    const netReturnAfterCostBps =
      pricesValid && validCost
        ? normalizeZero(grossSimpleReturnBps - roundTripCostBps)
        : Number.NaN;

    const volScaledReturn =
      pricesValid && Number.isFinite(volDailyEntry) && volDailyEntry > 0
        ? normalizeZero(grossLogReturn / (volDailyEntry * sqrtH))
        : Number.NaN;

    const finalOutcome: DirectionalSide = pricesValid ? tripleBarrierOutcome : 0;

    labels.push({
      entryIndex: t,
      resolveIndex,
      entryUtcSec: entryBar.timestampUtcSec,
      resolveUtcSec,
      horizonBars,
      grossLogReturn,
      grossSimpleReturnBps,
      netReturnAfterCostBps,
      realizedVolEntry: volDailyEntry,
      volScaledReturn,
      tripleBarrierOutcome: finalOutcome,
    });
  }

  return labels;
}

export function toCausalHorizonLabelDto(label: CausalHorizonLabel): CausalHorizonLabelDto {
  return {
    entryIndex: label.entryIndex,
    resolveIndex: label.resolveIndex,
    entryUtcSec: toDtoNullable(label.entryUtcSec),
    resolveUtcSec: toDtoNullable(label.resolveUtcSec),
    horizonBars: label.horizonBars,
    grossLogReturn: toDtoNullable(label.grossLogReturn),
    grossSimpleReturnBps: toDtoNullable(label.grossSimpleReturnBps),
    netReturnAfterCostBps: toDtoNullable(label.netReturnAfterCostBps),
    realizedVolEntry: toDtoNullable(label.realizedVolEntry),
    volScaledReturn: toDtoNullable(label.volScaledReturn),
    tripleBarrierOutcome: label.tripleBarrierOutcome,
  };
}
