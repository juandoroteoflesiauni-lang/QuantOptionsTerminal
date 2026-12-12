import { getMarketParts, MAX_TIME_SECONDS, type UsEquitySessionPhase } from '../../../src/core/sessions.js';
import { resolveUsExchangeCalendarDay, usHistoricalSession } from '../../../src/core/usHistorical.js';

export const MARKET_TIME_ZONE = 'America/New_York';
const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: MARKET_TIME_ZONE,
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function isUtcSecond(value: number | null | undefined): value is number {
  return value != null && Number.isSafeInteger(value) && Math.abs(value) <= MAX_TIME_SECONDS;
}

/** Presentation only. Never apply the New York offset to stored bar times. */
export function formatMarketTime(utcSeconds: number | null | undefined): string {
  return isUtcSecond(utcSeconds) ? timeFormatter.format(utcSeconds * 1_000) + ' ET' : '—';
}

export function formatMarketDateTime(utcSeconds: number | null | undefined): string {
  if (!isUtcSecond(utcSeconds)) return '—';
  return getMarketParts(utcSeconds, 'EQUITY').dateKey + ' ' + formatMarketTime(utcSeconds);
}

/** The clock reflects the published trading calendar, independent of feed availability. */
export function nysePhaseAt(utcSeconds: number | null | undefined): UsEquitySessionPhase | 'UNKNOWN' {
  if (!isUtcSecond(utcSeconds)) return 'UNKNOWN';
  const { dateKey } = getMarketParts(utcSeconds, 'EQUITY');
  if (!resolveUsExchangeCalendarDay(dateKey).isVerifiedCoverage) return 'UNKNOWN';
  const session = usHistoricalSession(utcSeconds);
  if (!session || utcSeconds < session.extendedOpen || utcSeconds >= session.extendedClose) return 'CLOSED';
  if (utcSeconds < session.open) return 'PRE_MARKET';
  return utcSeconds < session.close ? 'RTH' : 'AFTER_HOURS';
}
