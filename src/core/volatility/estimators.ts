/**
 * Pieza F3-4 — Estimadores Causales OHLC y Volatilidades Móviles (DR-1 Core).
 *
 * Incluye:
 *  - Validación estricta por barra OHLC + monotonía en segundos UTC (`< 1e11`).
 *  - Varianzas diarias causales (`ccSquaredReturn`, `overnightSquaredReturn`, `parkinsonVar`,
 *    `garmanKlassVar`, `rogersSatchellVar`, `gkWithOvernightVar`).
 *  - Volatilidad anualizada en ventana móvil (`computeRollingWindowVolatilities`), reutilizando
 *    `computeYangZhangVolatility` y `computeTimeScaledVolatility` desde `src/core/econometrics/`
 *    en modo solo lectura sin duplicar código.
 */

import {
  computeTimeScaledVolatility,
  computeYangZhangVolatility,
  type BymaLiteBarInput,
  type OhlcBar,
  type TimeScaledVolatilityResult,
} from '../econometrics/index.js';
import {
  isValidVolatilityUtcSec,
  TRADING_DAYS_PER_YEAR,
  VOLATILITY_CONTEXT_GOVERNANCE,
  type DailyOhlcVariancePoint,
  type RollingWindowVolatilityPoint,
  type VolatilityBarInput,
} from './types.js';

export const DEFAULT_ROLLING_VOLATILITY_WINDOW = 20;

const PARKINSON_DENOM = 4 * Math.LN2;
const GARMAN_KLASS_COEFF = 2 * Math.LN2 - 1;
const SQRT_TRADING_DAYS = Math.sqrt(TRADING_DAYS_PER_YEAR);

export function normalizeZero(x: number): number {
  return Object.is(x, -0) ? 0 : x;
}

/**
 * Valida estrictamente el sobre OHLC y volumen de una barra individual (sin contexto temporal).
 */
export function isValidSingleVolatilityOhlc(bar: VolatilityBarInput): boolean {
  if (bar.isMissingBar === true) {
    return false;
  }
  if (!isValidVolatilityUtcSec(bar.timestampUtcSec)) {
    return false;
  }
  if (
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close) ||
    !Number.isFinite(bar.volume)
  ) {
    return false;
  }
  if (
    bar.open <= 0 ||
    bar.high <= 0 ||
    bar.low <= 0 ||
    bar.close <= 0 ||
    bar.volume < 0
  ) {
    return false;
  }
  const maxOC = Math.max(bar.open, bar.close);
  const minOC = Math.min(bar.open, bar.close);
  return bar.high >= maxOC && bar.low <= minOC && bar.high >= bar.low;
}

/**
 * Conversión aritmética pura (Hinnant civil-from-days) de segundos UTC a `YYYY-MM-DD`,
 * sin usar `Date` ni reloj del sistema.
 */
export function utcSecToIsoDatePure(timestampUtcSec: number): string {
  if (!isValidVolatilityUtcSec(timestampUtcSec)) {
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
 * Adapta una ventana causal `bars[startIdx..endIdx]` al contrato `BymaLiteBarInput[]` y delega
 * en `computeTimeScaledVolatility` (`src/core/econometrics/`).
 */
export function evaluateCausalWindowTimeScaledVolatility(
  bars: readonly VolatilityBarInput[],
  startIdx: number,
  endIdx: number,
): TimeScaledVolatilityResult {
  const nanResult: TimeScaledVolatilityResult = {
    observationCount: 0,
    totalElapsedSessions: 0,
    meanReturnPerDay: Number.NaN,
    sigmaTimeScaledDaily: Number.NaN,
    sigmaTimeScaledAnnual: Number.NaN,
  };

  if (
    !Number.isInteger(startIdx) ||
    !Number.isInteger(endIdx) ||
    startIdx < 0 ||
    endIdx >= bars.length ||
    endIdx < startIdx
  ) {
    return nanResult;
  }

  const mapped: BymaLiteBarInput[] = [];
  let lastValidTs = -Infinity;

  // Verificar monotonía de timestamps desde el inicio del prefijo hasta endIdx para garantizar
  // causalidad de prefijo exacta incluso si hubo desorden antes de startIdx.
  for (let k = 0; k < startIdx; k += 1) {
    const preBar = bars[k];
    if (preBar === undefined || !isValidVolatilityUtcSec(preBar.timestampUtcSec)) {
      return nanResult;
    }
    if (preBar.timestampUtcSec <= lastValidTs) {
      return nanResult;
    }
    lastValidTs = preBar.timestampUtcSec;
  }

  for (let i = startIdx; i <= endIdx; i += 1) {
    const bar = bars[i];
    if (bar === undefined || !isValidVolatilityUtcSec(bar.timestampUtcSec)) {
      return nanResult;
    }
    if (bar.timestampUtcSec <= lastValidTs) {
      return nanResult;
    }
    lastValidTs = bar.timestampUtcSec;

    const isOfficial = bar.isOfficialTradingDay ?? true;
    const isMissing = bar.isMissingBar === true;

    let notionalArs = 0;
    if (isOfficial && !isMissing) {
      if (!isValidSingleVolatilityOhlc(bar)) {
        return nanResult;
      }
      if (bar.notionalVolumeArs !== undefined && bar.notionalVolumeArs !== null) {
        if (!Number.isFinite(bar.notionalVolumeArs) || bar.notionalVolumeArs < 0) {
          return nanResult;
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

  return computeTimeScaledVolatility(mapped);
}

/**
 * Calcula la serie causal de varianzas diarias OHLC por barra (`computeDailyOhlcVarianceSeries`).
 *
 * Reglas estrictas:
 *  - `timestampUtcSec` debe ser entero finito `> 0`, `< 1e11` y estrictamente creciente respecto
 *    a todas las barras válidas previas (y la barra inmediatamente anterior debe tener timestamp válido).
 *  - Cualquier barra inválida produce `isValidOhlc: false` y `Number.NaN` en todas las varianzas
 *    de esa barra (cero fallbacks a `0`).
 *  - `ccSquaredReturn`, `overnightSquaredReturn` y `gkWithOvernightVar` requieren que tanto `t`
 *    como `t - 1` sean barras OHLC válidas (`NaN` en `t === 0` o tras una barra corrupta).
 */
export function computeDailyOhlcVarianceSeries(
  bars: readonly VolatilityBarInput[],
): readonly DailyOhlcVariancePoint[] {
  const n = bars.length;
  const out: DailyOhlcVariancePoint[] = [];
  let maxValidTimestamp = -Infinity;
  let prevBarValid = false;
  let prevClose = Number.NaN;

  for (let t = 0; t < n; t += 1) {
    const bar = bars[t];
    if (bar === undefined) {
      out.push({
        timestampUtcSec: Number.NaN,
        ccSquaredReturn: Number.NaN,
        overnightSquaredReturn: Number.NaN,
        parkinsonVar: Number.NaN,
        garmanKlassVar: Number.NaN,
        rogersSatchellVar: Number.NaN,
        gkWithOvernightVar: Number.NaN,
        isValidOhlc: false,
      });
      prevBarValid = false;
      prevClose = Number.NaN;
      continue;
    }

    const tsValid = isValidVolatilityUtcSec(bar.timestampUtcSec);
    const prevRawTsValid =
      t === 0 ? true : isValidVolatilityUtcSec(bars[t - 1]?.timestampUtcSec ?? Number.NaN);
    const prevRawTs = t === 0 ? -Infinity : (bars[t - 1]?.timestampUtcSec ?? Number.NaN);
    const isMonotonic =
      tsValid &&
      bar.timestampUtcSec > maxValidTimestamp &&
      (t === 0 || (prevRawTsValid && bar.timestampUtcSec > prevRawTs));

    if (tsValid && bar.timestampUtcSec > maxValidTimestamp) {
      maxValidTimestamp = bar.timestampUtcSec;
    }

    const singleValid = isValidSingleVolatilityOhlc(bar);
    const barValid = isMonotonic && singleValid;

    if (!barValid) {
      out.push({
        timestampUtcSec: tsValid ? bar.timestampUtcSec : Number.NaN,
        ccSquaredReturn: Number.NaN,
        overnightSquaredReturn: Number.NaN,
        parkinsonVar: Number.NaN,
        garmanKlassVar: Number.NaN,
        rogersSatchellVar: Number.NaN,
        gkWithOvernightVar: Number.NaN,
        isValidOhlc: false,
      });
      prevBarValid = false;
      prevClose = Number.NaN;
      continue;
    }

    const logHL = Math.log(bar.high / bar.low);
    const logCO = Math.log(bar.close / bar.open);
    const logHC = Math.log(bar.high / bar.close);
    const logHO = Math.log(bar.high / bar.open);
    const logLC = Math.log(bar.low / bar.close);
    const logLO = Math.log(bar.low / bar.open);

    const parkinsonVar = normalizeZero((logHL * logHL) / PARKINSON_DENOM);
    const garmanKlassVar = normalizeZero(
      0.5 * logHL * logHL - GARMAN_KLASS_COEFF * logCO * logCO,
    );
    const rogersSatchellVar = normalizeZero(logHC * logHO + logLC * logLO);

    let ccSquaredReturn = Number.NaN;
    let overnightSquaredReturn = Number.NaN;
    let gkWithOvernightVar = Number.NaN;

    if (t > 0 && prevBarValid && Number.isFinite(prevClose) && prevClose > 0) {
      const logCC = Math.log(bar.close / prevClose);
      const logOCPrev = Math.log(bar.open / prevClose);
      ccSquaredReturn = normalizeZero(logCC * logCC);
      overnightSquaredReturn = normalizeZero(logOCPrev * logOCPrev);
      gkWithOvernightVar = normalizeZero(overnightSquaredReturn + garmanKlassVar);
    }

    out.push({
      timestampUtcSec: bar.timestampUtcSec,
      ccSquaredReturn,
      overnightSquaredReturn,
      parkinsonVar,
      garmanKlassVar,
      rogersSatchellVar,
      gkWithOvernightVar,
      isValidOhlc: true,
    });

    prevBarValid = true;
    prevClose = bar.close;
  }

  return out;
}

/**
 * Calcula volatilidades anualizadas (`sqrt(252)`) sobre ventana móvil causal de `windowBars` observaciones.
 *
 * - Para estimadores intradiarios de rango por barra (`parkinsonVolAnn`, `garmanKlassVolAnn`,
 *   `rogersSatchellVolAnn`), promedia `windowBars` barras válidas `t - windowBars + 1 .. t`.
 * - Para estimadores con salto interdiario (`ccVolAnn`, `yangZhangVolAnn`, `timeScaledVolAnn`),
 *   evalúa `windowBars` intervalos sobre las `windowBars + 1` sesiones `t - windowBars .. t`.
 * - Reutiliza `computeYangZhangVolatility` y `computeTimeScaledVolatility` desde `src/core/econometrics/`.
 */
export function computeRollingWindowVolatilities(
  bars: readonly VolatilityBarInput[],
  windowBars: number = DEFAULT_ROLLING_VOLATILITY_WINDOW,
): readonly RollingWindowVolatilityPoint[] {
  const n = bars.length;
  const daily = computeDailyOhlcVarianceSeries(bars);
  const validWindow = Number.isInteger(windowBars) && windowBars >= 2;
  const out: RollingWindowVolatilityPoint[] = [];

  for (let t = 0; t < n; t += 1) {
    const rawTs = bars[t]?.timestampUtcSec ?? Number.NaN;
    const tsOut = isValidVolatilityUtcSec(rawTs) ? rawTs : Number.NaN;

    if (!validWindow) {
      out.push({
        timestampUtcSec: tsOut,
        timestampUnit: 'UTC_SECONDS',
        windowBars,
        ccVolAnn: Number.NaN,
        parkinsonVolAnn: Number.NaN,
        garmanKlassVolAnn: Number.NaN,
        rogersSatchellVolAnn: Number.NaN,
        yangZhangVolAnn: Number.NaN,
        timeScaledVolAnn: Number.NaN,
        governance: VOLATILITY_CONTEXT_GOVERNANCE,
      });
      continue;
    }

    let parkinsonVolAnn = Number.NaN;
    let garmanKlassVolAnn = Number.NaN;
    let rogersSatchellVolAnn = Number.NaN;

    if (t >= windowBars - 1) {
      let sumPk = 0;
      let sumGk = 0;
      let sumRs = 0;
      let allRangeValid = true;
      for (let s = t - windowBars + 1; s <= t; s += 1) {
        const pt = daily[s];
        const b = bars[s];
        if (
          pt === undefined ||
          b === undefined ||
          !pt.isValidOhlc ||
          b.volume === 0 ||
          !Number.isFinite(pt.parkinsonVar) ||
          !Number.isFinite(pt.garmanKlassVar) ||
          !Number.isFinite(pt.rogersSatchellVar)
        ) {
          allRangeValid = false;
          break;
        }
        sumPk += pt.parkinsonVar;
        sumGk += pt.garmanKlassVar;
        sumRs += pt.rogersSatchellVar;
      }

      if (allRangeValid) {
        const meanPk = sumPk / windowBars;
        const meanGk = sumGk / windowBars;
        const meanRs = sumRs / windowBars;
        parkinsonVolAnn =
          meanPk >= 0 ? normalizeZero(Math.sqrt(meanPk) * SQRT_TRADING_DAYS) : Number.NaN;
        garmanKlassVolAnn =
          meanGk >= 0 ? normalizeZero(Math.sqrt(meanGk) * SQRT_TRADING_DAYS) : Number.NaN;
        rogersSatchellVolAnn =
          meanRs >= 0 ? normalizeZero(Math.sqrt(meanRs) * SQRT_TRADING_DAYS) : Number.NaN;
      }
    }

    let ccVolAnn = Number.NaN;
    let yangZhangVolAnn = Number.NaN;
    let timeScaledVolAnn = Number.NaN;

    if (t >= windowBars) {
      let sumCc = 0;
      let allCcValid = true;
      let allYzValid = true;
      const yzWindow: OhlcBar[] = [];

      const firstBar = bars[t - windowBars];
      const firstPt = daily[t - windowBars];
      if (
        firstBar === undefined ||
        firstPt === undefined ||
        !firstPt.isValidOhlc ||
        firstBar.volume === 0
      ) {
        allYzValid = false;
      } else {
        yzWindow.push({
          open: firstBar.open,
          high: firstBar.high,
          low: firstBar.low,
          close: firstBar.close,
        });
      }

      for (let s = t - windowBars + 1; s <= t; s += 1) {
        const pt = daily[s];
        const b = bars[s];
        if (
          pt === undefined ||
          b === undefined ||
          !pt.isValidOhlc ||
          b.volume === 0 ||
          !Number.isFinite(pt.ccSquaredReturn)
        ) {
          allCcValid = false;
          allYzValid = false;
          break;
        }
        sumCc += pt.ccSquaredReturn;
        if (allYzValid) {
          yzWindow.push({
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          });
        }
      }

      if (allCcValid) {
        const meanCc = sumCc / windowBars;
        ccVolAnn = meanCc >= 0 ? normalizeZero(Math.sqrt(meanCc) * SQRT_TRADING_DAYS) : Number.NaN;
      }

      if (allYzValid && yzWindow.length === windowBars + 1) {
        const yzRes = computeYangZhangVolatility(yzWindow);
        yangZhangVolAnn = Number.isFinite(yzRes.yangZhangAnnual)
          ? normalizeZero(yzRes.yangZhangAnnual)
          : Number.NaN;
      }

      const tsRes = evaluateCausalWindowTimeScaledVolatility(bars, t - windowBars, t);
      timeScaledVolAnn = Number.isFinite(tsRes.sigmaTimeScaledAnnual)
        ? normalizeZero(tsRes.sigmaTimeScaledAnnual)
        : Number.NaN;
    }

    out.push({
      timestampUtcSec: tsOut,
      timestampUnit: 'UTC_SECONDS',
      windowBars,
      ccVolAnn,
      parkinsonVolAnn,
      garmanKlassVolAnn,
      rogersSatchellVolAnn,
      yangZhangVolAnn,
      timeScaledVolAnn,
      governance: VOLATILITY_CONTEXT_GOVERNANCE,
    });
  }

  return out;
}
