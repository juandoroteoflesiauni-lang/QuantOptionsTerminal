/**
 * Pieza P1-4 — Calendario causal unificado BYMA / US (NYSE & Nasdaq).
 *
 * Responsabilidades:
 * - Resolver causalmente `bymaScheduleEra` desde la fecha civil en `America/Argentina/Buenos_Aires`.
 * - Soportar término de liquidación explícito `SettlementTerm = 'T1_24H' | 'T0_CI'` (default `'T1_24H'`).
 * - Aplicar intervalos semiabiertos `[apertura, cierre)` al segundo exacto en ambos mercados.
 * - Reutilizar el calendario oficial NYSE/Nasdaq 2020–2028 (`src/core/usHistorical.ts`) con precedencia:
 *   1) Feriado completo / fin de semana > 2) Cierre anticipado 13:00 ET > 3) Rueda regular 16:00 ET > 4) Sin cobertura.
 * - Evaluar independientemente `bymaOpen` y `nyOpen` antes de derivar `sessionRegime`.
 */

import {
  formatCivilDayIndex,
  getBuenosAiresParts,
  getNewYorkPartsAndDst,
  isValidUtcSec,
  parseCivilDateKey,
  type DstMode,
} from './ggal/types.js';
import {
  resolveUsExchangeCalendarDay,
  type UsCalendarDayResolution,
  type UsCalendarDayStatus,
} from './usHistorical.js';

export type SettlementTerm = 'T1_24H' | 'T0_CI';

export const DEFAULT_SETTLEMENT_TERM: SettlementTerm = 'T1_24H';

export type BymaScheduleEra =
  | 'BYMA_PRE_JUL2025'
  | 'BYMA_JUL2025_OCT2026'
  | 'BYMA_NOV2026_PLUS';

export type PitSessionRegime =
  | 'BYMA_ONLY'
  | 'OVERLAP'
  | 'NASDAQ_SOLO_17_18'
  | 'PREMARKET_REPRICE'
  | 'CLOSED';

export type BymaCalendarDayStatus =
  | 'REGULAR_SESSION'
  | 'FULL_HOLIDAY'
  | 'WEEKEND'
  | 'CONDITIONED_UNVERIFIED_SESSION'
  | 'OUT_OF_COVERAGE';

export type MarketClosedReason =
  | null
  | 'WEEKEND'
  | 'FULL_HOLIDAY'
  | 'PRE_OPEN'
  | 'POST_EARLY_CLOSE'
  | 'POST_REGULAR_CLOSE'
  | 'OUT_OF_CALENDAR_COVERAGE';

export interface BymaScheduleWindow {
  readonly bymaScheduleEra: BymaScheduleEra;
  readonly settlementTerm: SettlementTerm;
  readonly openMinutesArt: number;
  readonly closeMinutesArt: number;
  readonly sourceRef: string;
}

export interface PitCalendarOptions {
  readonly arHolidays?: readonly string[];
  readonly usHolidays?: readonly string[];
  readonly settlementTerm?: SettlementTerm;
  /**
   * Escenarios futuros o fuera de la ventana certificada de feriados BYMA (2024–2026):
   * por defecto `false` (no certifica apertura sobre cobertura no verificada).
   * Cuando es `true`, evalúa horarios condicionando a día hábil válido (`isVerifiedSession = false`).
   */
  readonly assumeValidSessionWhenUnverified?: boolean;
}

export interface PitMarketCalendarEvaluation {
  readonly asOfUtcSec: number;
  readonly sessionRegime: PitSessionRegime;
  readonly bymaScheduleEra: BymaScheduleEra;
  readonly settlementTerm: SettlementTerm;
  readonly dstMode: DstMode;
  readonly arDateKey: string;
  readonly nyDateKey: string;
  readonly bymaOpen: boolean;
  readonly nyOpen: boolean;
  readonly hasEffectiveOverlap: boolean;
  readonly inBymaPreMarket: boolean;
  readonly isArTradingDay: boolean;
  readonly isUsTradingDay: boolean;
  readonly isUsEarlyCloseDay: boolean;
  readonly bymaOpenMinutesArt: number;
  readonly bymaCloseMinutesArt: number;
  readonly usOpenMinutesEt: number;
  readonly usEffectiveCloseMinutesEt: number | null;
  readonly bymaCalendarStatus: BymaCalendarDayStatus;
  readonly usCalendarStatus: UsCalendarDayStatus;
  readonly bymaClosedReason: MarketClosedReason;
  readonly usClosedReason: MarketClosedReason;
  readonly isVerifiedSession: boolean;
}

const PREMARKET_START_ART_SEC = 6 * 3_600; // 06:00:00 ART
const US_REGULAR_OPEN_ET_MIN = 9 * 60 + 30; // 09:30 ET

export const BYMA_VERIFIED_COVERAGE_START = '2024-01-01';
export const BYMA_VERIFIED_COVERAGE_END = '2026-12-31';

/**
 * Feriados nacionales inamovibles/trasladados (Ley 27.399) e inhábiles bursátiles BYMA
 * verificados para el período 2024-01-01 .. 2026-12-31.
 */
export const VERIFIED_BYMA_HOLIDAYS_2024_2026: ReadonlySet<string> = new Set<string>([
  // 2024
  '2024-01-01',
  '2024-02-12',
  '2024-02-13',
  '2024-03-24',
  '2024-03-29',
  '2024-04-01',
  '2024-04-02',
  '2024-05-01',
  '2024-05-25',
  '2024-06-17',
  '2024-06-20',
  '2024-06-21',
  '2024-07-09',
  '2024-08-17',
  '2024-10-11',
  '2024-10-12',
  '2024-11-18',
  '2024-12-08',
  '2024-12-25',
  '2024-12-31',
  // 2025
  '2025-01-01',
  '2025-03-03',
  '2025-03-04',
  '2025-03-24',
  '2025-04-02',
  '2025-04-18',
  '2025-05-01',
  '2025-05-25',
  '2025-06-16',
  '2025-06-20',
  '2025-07-09',
  '2025-08-17',
  '2025-10-12',
  '2025-11-24',
  '2025-12-08',
  '2025-12-25',
  '2025-12-31',
  // 2026
  '2026-01-01',
  '2026-02-16',
  '2026-02-17',
  '2026-03-24',
  '2026-04-02',
  '2026-04-03',
  '2026-05-01',
  '2026-05-25',
  '2026-06-15',
  '2026-06-20',
  '2026-07-09',
  '2026-08-17',
  '2026-10-12',
  '2026-11-23',
  '2026-12-08',
  '2026-12-25',
  '2026-12-31',
]);

/**
 * Resuelve la era normativa BYMA y su ventana horaria `[openMinutesArt, closeMinutesArt)`
 * exclusivamente a partir de la fecha civil local en `America/Argentina/Buenos_Aires`.
 */
export function resolveBymaScheduleWindow(
  arDateKey: string,
  settlementTerm: SettlementTerm = DEFAULT_SETTLEMENT_TERM,
): BymaScheduleWindow {
  if (!Number.isFinite(parseCivilDateKey(arDateKey))) {
    throw new Error(`Invalid Buenos Aires civil date key: ${arDateKey}`);
  }
  const rawTerm: string = settlementTerm;
  if (rawTerm !== 'T1_24H' && rawTerm !== 'T0_CI') {
    throw new Error(`Invalid settlementTerm: ${rawTerm}`);
  }

  if (arDateKey < '2025-07-28') {
    return {
      bymaScheduleEra: 'BYMA_PRE_JUL2025',
      settlementTerm,
      openMinutesArt: 11 * 60,
      closeMinutesArt: 17 * 60,
      sourceRef: 'Régimen horario histórico BYMA Renta Variable (11:00–17:00 ART hasta 2025-07-25)',
    };
  }

  if (arDateKey < '2026-11-02') {
    return {
      bymaScheduleEra: 'BYMA_JUL2025_OCT2026',
      settlementTerm,
      openMinutesArt: 10 * 60 + 30,
      closeMinutesArt: 17 * 60,
      sourceRef: 'Adelanto de apertura BYMA Renta Variable 10:30–17:00 ART (vigente desde 2025-07-28 hasta 2026-10-30)',
    };
  }

  return {
    bymaScheduleEra: 'BYMA_NOV2026_PLUS',
    settlementTerm,
    openMinutesArt: 10 * 60 + 30,
    closeMinutesArt: settlementTerm === 'T1_24H' ? 18 * 60 : 17 * 60,
    sourceRef: 'Comunicación BYMA Nº 19031 (vigente desde 2026-11-02: T1 24hs 10:30–18:00 ART, CI T0 10:30–17:00 ART)',
  };
}

function resolveBymaCalendarDay(
  arDateKey: string,
  weekday: number,
  extraHolidays: ReadonlySet<string>,
  assumeValidSessionWhenUnverified: boolean,
): {
  readonly status: BymaCalendarDayStatus;
  readonly isTradingDay: boolean;
  readonly isVerifiedCoverage: boolean;
} {
  const inVerifiedRange =
    arDateKey >= BYMA_VERIFIED_COVERAGE_START && arDateKey <= BYMA_VERIFIED_COVERAGE_END;

  if (weekday === 6 || weekday === 7) {
    return { status: 'WEEKEND', isTradingDay: false, isVerifiedCoverage: inVerifiedRange };
  }

  if (extraHolidays.has(arDateKey) || (inVerifiedRange && VERIFIED_BYMA_HOLIDAYS_2024_2026.has(arDateKey))) {
    return { status: 'FULL_HOLIDAY', isTradingDay: false, isVerifiedCoverage: inVerifiedRange };
  }

  if (inVerifiedRange) {
    return { status: 'REGULAR_SESSION', isTradingDay: true, isVerifiedCoverage: true };
  }

  if (assumeValidSessionWhenUnverified) {
    return {
      status: 'CONDITIONED_UNVERIFIED_SESSION',
      isTradingDay: true,
      isVerifiedCoverage: false,
    };
  }

  return { status: 'OUT_OF_COVERAGE', isTradingDay: false, isVerifiedCoverage: false };
}

/**
 * Evaluación causal integral del calendario BYMA/US para un instante `asOfUtcSec` (segundos UTC enteros).
 */
export function evaluatePitMarketCalendar(
  asOfUtcSec: number,
  options: PitCalendarOptions = {},
): PitMarketCalendarEvaluation {
  if (!isValidUtcSec(asOfUtcSec)) {
    throw new Error(`asOfUtcSec must be valid integer UTC seconds (got ${String(asOfUtcSec)})`);
  }

  const settlementTerm: SettlementTerm = options.settlementTerm ?? DEFAULT_SETTLEMENT_TERM;
  const rawOptTerm: string = settlementTerm;
  if (rawOptTerm !== 'T1_24H' && rawOptTerm !== 'T0_CI') {
    throw new Error(`Invalid settlementTerm: ${rawOptTerm}`);
  }

  const art = getBuenosAiresParts(asOfUtcSec);
  const ny = getNewYorkPartsAndDst(asOfUtcSec);

  const arHolidaySet = new Set(options.arHolidays ?? []);
  const usHolidaySet = new Set(options.usHolidays ?? []);
  const assumeUnverified = options.assumeValidSessionWhenUnverified === true;

  const bymaSchedule = resolveBymaScheduleWindow(art.dateKey, settlementTerm);
  const bymaDay = resolveBymaCalendarDay(
    art.dateKey,
    art.weekday,
    arHolidaySet,
    assumeUnverified,
  );
  const usDay: UsCalendarDayResolution = resolveUsExchangeCalendarDay(ny.dateKey, usHolidaySet);

  const artSecondsOfDay = art.hour * 3_600 + art.minute * 60 + art.second;
  const nySecondsOfDay = ny.hour * 3_600 + ny.minute * 60 + ny.second;

  const bymaOpenSec = bymaSchedule.openMinutesArt * 60;
  const bymaCloseSec = bymaSchedule.closeMinutesArt * 60;
  const usOpenSec = US_REGULAR_OPEN_ET_MIN * 60;
  const usCloseSec =
    usDay.effectiveCloseMinutesEt !== null ? usDay.effectiveCloseMinutesEt * 60 : null;

  // Evaluación estrictamente independiente de aperturas efectivas [apertura, cierre)
  const bymaOpen =
    bymaDay.isTradingDay && artSecondsOfDay >= bymaOpenSec && artSecondsOfDay < bymaCloseSec;
  const nyOpen =
    usDay.isTradingDay &&
    usCloseSec !== null &&
    nySecondsOfDay >= usOpenSec &&
    nySecondsOfDay < usCloseSec;

  const hasEffectiveOverlap = bymaOpen && nyOpen;
  const inBymaPreMarket =
    bymaDay.isTradingDay &&
    artSecondsOfDay >= PREMARKET_START_ART_SEC &&
    artSecondsOfDay < bymaOpenSec;

  let bymaClosedReason: MarketClosedReason = null;
  if (!bymaOpen) {
    if (bymaDay.status === 'WEEKEND') {
      bymaClosedReason = 'WEEKEND';
    } else if (bymaDay.status === 'FULL_HOLIDAY') {
      bymaClosedReason = 'FULL_HOLIDAY';
    } else if (bymaDay.status === 'OUT_OF_COVERAGE') {
      bymaClosedReason = 'OUT_OF_CALENDAR_COVERAGE';
    } else if (artSecondsOfDay < bymaOpenSec) {
      bymaClosedReason = 'PRE_OPEN';
    } else {
      bymaClosedReason = 'POST_REGULAR_CLOSE';
    }
  }

  let usClosedReason: MarketClosedReason = null;
  if (!nyOpen) {
    if (usDay.status === 'WEEKEND') {
      usClosedReason = 'WEEKEND';
    } else if (usDay.status === 'FULL_HOLIDAY') {
      usClosedReason = 'FULL_HOLIDAY';
    } else if (usDay.status === 'OUT_OF_COVERAGE') {
      usClosedReason = 'OUT_OF_CALENDAR_COVERAGE';
    } else if (nySecondsOfDay < usOpenSec) {
      usClosedReason = 'PRE_OPEN';
    } else if (usDay.isEarlyCloseDay) {
      usClosedReason = 'POST_EARLY_CLOSE';
    } else {
      usClosedReason = 'POST_REGULAR_CLOSE';
    }
  }

  // Derivación posterior de `sessionRegime` sin sobrescribir estados reales de apertura:
  // `PREMARKET_REPRICE` solo aplica cuando AMBOS mercados están fuera de RTH y BYMA está en preapertura.
  // Si NY ya está abierto (p. ej. 10:30–11:00 ART en BYMA_PRE_JUL2025 durante EDT), nunca se clasifica NY como cerrado.
  let sessionRegime: PitSessionRegime;
  if (bymaOpen && nyOpen) {
    sessionRegime = 'OVERLAP';
  } else if (bymaOpen && !nyOpen) {
    sessionRegime = 'BYMA_ONLY';
  } else if (!bymaOpen && nyOpen) {
    sessionRegime = 'NASDAQ_SOLO_17_18';
  } else if (inBymaPreMarket) {
    sessionRegime = 'PREMARKET_REPRICE';
  } else {
    sessionRegime = 'CLOSED';
  }

  return {
    asOfUtcSec,
    sessionRegime,
    bymaScheduleEra: bymaSchedule.bymaScheduleEra,
    settlementTerm,
    dstMode: ny.dstMode,
    arDateKey: art.dateKey,
    nyDateKey: ny.dateKey,
    bymaOpen,
    nyOpen,
    hasEffectiveOverlap,
    inBymaPreMarket,
    isArTradingDay: bymaDay.isTradingDay,
    isUsTradingDay: usDay.isTradingDay,
    isUsEarlyCloseDay: usDay.isEarlyCloseDay,
    bymaOpenMinutesArt: bymaSchedule.openMinutesArt,
    bymaCloseMinutesArt: bymaSchedule.closeMinutesArt,
    usOpenMinutesEt: US_REGULAR_OPEN_ET_MIN,
    usEffectiveCloseMinutesEt: usDay.effectiveCloseMinutesEt,
    bymaCalendarStatus: bymaDay.status,
    usCalendarStatus: usDay.status,
    bymaClosedReason,
    usClosedReason,
    isVerifiedSession: bymaDay.isVerifiedCoverage && usDay.isVerifiedCoverage,
  };
}

/** Verified trading days in (local valuation date, contractual expiry date]. */
export function tradingSessionsToExpiry(
  asOfUtcSec: number,
  expirationDate: string,
  market: 'US' | 'AR',
  holidays: readonly string[] = [],
): number {
  if (!isValidUtcSec(asOfUtcSec)) return Number.NaN;
  const local = market === 'US' ? getNewYorkPartsAndDst(asOfUtcSec) : getBuenosAiresParts(asOfUtcSec);
  const start = parseCivilDateKey(local.dateKey);
  const end = parseCivilDateKey(expirationDate);
  if (!Number.isFinite(end) || end < start) return Number.NaN;
  const extra = new Set(holidays);
  let sessions = 0;
  for (let day = start; day <= end; day++) {
    const key = formatCivilDayIndex(day);
    const calendar = market === 'US'
      ? resolveUsExchangeCalendarDay(key, extra)
      : resolveBymaCalendarDay(key, ((local.weekday - 1 + day - start) % 7) + 1, extra, false);
    if (!calendar.isVerifiedCoverage) return Number.NaN;
    if (day > start && calendar.isTradingDay) sessions++;
  }
  return sessions;
}
